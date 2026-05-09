const express = require('express');
const multer  = require('multer');
const cors    = require('cors');
const csv     = require('csv-parse/sync');
const { Pool } = require('pg');
const fetch   = require('node-fetch');
const path    = require('path');
const fs      = require('fs');

const app  = express();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

app.use(cors());
app.use(express.json());
app.use(express.static(__dirname));

// ─── PP products ────────────────────────────────────────────────────────────
const PP = [
  'Karuppu Kavuni','Thuyamalli','Rajamudi','Foxtail Millet','Little Millet',
  'Bajra Atta','Jowar Atta','Ragi Atta','Sharbati Atta','Besan',
  'Whole Green Moong','Kala Chana','White Chickpeas','Toor Dal',
  'Split Green Moong','Sugarcane Jaggery','Liquid Date Palm Jaggery'
];
const isBLR = (city='', zip='') => {
  const c = city.toLowerCase();
  return ['bangalore','bengaluru','bengalore','banglore','whitefield'].some(k=>c.includes(k))
    || zip.startsWith('56');
};
const isPP  = name => PP.some(p => name.toLowerCase().includes(p.toLowerCase()));
const normPhone = p => { p=(p||'').replace(/\D/g,''); if(p.startsWith('91')&&p.length===12) p=p.slice(2); return p; };

// ─── DB setup ────────────────────────────────────────────────────────────────
async function setupDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS orders (
      order_name TEXT PRIMARY KEY,
      email TEXT, phone TEXT, name TEXT,
      city TEXT, zip TEXT,
      created_at DATE, total NUMERIC, refunded NUMERIC,
      financial_status TEXT, items JSONB
    );
    CREATE TABLE IF NOT EXISTS calls (
      id SERIAL PRIMARY KEY,
      member_name TEXT, mobile TEXT,
      call_date DATE, transcript TEXT,
      uploaded_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY, value TEXT
    );
  `);
  console.log('DB ready');
}

// ─── Upload Shopify CSV ───────────────────────────────────────────────────────
app.post('/api/upload-orders', upload.single('file'), async (req, res) => {
  try {
    const rows = csv.parse(req.file.buffer.toString('utf8'), { columns: true, skip_empty_lines: true });

    // Group by order name
    const grouped = {};
    for (const r of rows) {
      if (!grouped[r.Name]) grouped[r.Name] = [];
      grouped[r.Name].push(r);
    }

    let inserted = 0, skipped = 0;
    for (const [orderName, orderRows] of Object.entries(grouped)) {
      const r0 = orderRows[0];
      const city = r0['Shipping City'] || '';
      const zip  = (r0['Shipping Zip'] || '').trim();
      const hasPP = orderRows.some(r => isPP(r['Lineitem name'] || ''));

      if (!hasPP || !isBLR(city, zip) || r0['Financial Status'] === 'refunded') {
        skipped++; continue;
      }

      const items = orderRows.map(r => ({
        name:  r['Lineitem name'],
        qty:   parseInt(r['Lineitem quantity'] || '1'),
        price: parseFloat(r['Lineitem price'] || '0'),
        is_pp: isPP(r['Lineitem name'] || '')
      }));

      await pool.query(`
        INSERT INTO orders (order_name,email,phone,name,city,zip,created_at,total,refunded,financial_status,items)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
        ON CONFLICT (order_name) DO UPDATE SET
          total=EXCLUDED.total, refunded=EXCLUDED.refunded,
          financial_status=EXCLUDED.financial_status, items=EXCLUDED.items
      `, [
        orderName,
        (r0['Email']||'').toLowerCase().trim(),
        normPhone(r0['Shipping Phone']||r0['Phone']||''),
        (r0['Shipping Name']||r0['Billing Name']||'').trim(),
        city, zip,
        r0['Created at']?.slice(0,10),
        parseFloat(r0['Total']||'0'),
        parseFloat(r0['Refunded Amount']||'0'),
        r0['Financial Status']||'',
        JSON.stringify(items)
      ]);
      inserted++;
    }

    await pool.query(`INSERT INTO meta VALUES ('last_upload',$1) ON CONFLICT (key) DO UPDATE SET value=$1`,
      [new Date().toISOString()]);

    res.json({ ok: true, inserted, skipped, total: inserted+skipped });
  } catch(e) {
    console.error(e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ─── Upload Calls CSV ─────────────────────────────────────────────────────────
app.post('/api/upload-calls', upload.single('file'), async (req, res) => {
  try {
    const rows = csv.parse(req.file.buffer.toString('utf8'), { columns: true, skip_empty_lines: true });
    await pool.query('DELETE FROM calls');

    for (const r of rows) {
      const d = parseCallDate(r['Date of Call']||'');
      if (!d) continue;
      await pool.query(
        `INSERT INTO calls (member_name,mobile,call_date,transcript) VALUES ($1,$2,$3,$4)`,
        [(r['Name']||'').trim(), normPhone(r['Mobile']||''), d, (r['Call Transcript']||'').trim()]
      );
    }

    await pool.query(`INSERT INTO meta VALUES ('last_calls_upload',$1) ON CONFLICT (key) DO UPDATE SET value=$1`,
      [new Date().toISOString()]);

    res.json({ ok: true, count: rows.length });
  } catch(e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

function parseCallDate(d) {
  d = d.trim();
  if (d === '5th-15th April')  return '2026-04-05';
  if (d === '15th-22nd April') return '2026-04-15';
  if (d === '29/0426')         return '2026-04-29';
  let m = d.match(/^(\d{2})\/(\d{2})\/26$/);
  if (m) return `2026-${m[2]}-${m[1]}`;
  m = d.match(/^24\/04\/(\d{2})$/);
  if (m) return `2026-04-${m[1]}`;
  return null;
}

// ─── Sync Google Sheet ────────────────────────────────────────────────────────
app.post('/api/sync-sheet', async (req, res) => {
  try {
    const sheetUrl = process.env.GOOGLE_SHEET_CSV_URL;
    if (!sheetUrl) return res.status(400).json({ ok: false, error: 'No sheet URL configured' });

    const response = await fetch(sheetUrl);
    const text     = await response.text();
    const rows     = csv.parse(text, { columns: true, skip_empty_lines: true });

    await pool.query('DELETE FROM calls');
    for (const r of rows) {
      const d = parseCallDate(r['Date of Call']||'');
      if (!d) continue;
      await pool.query(
        `INSERT INTO calls (member_name,mobile,call_date,transcript) VALUES ($1,$2,$3,$4)`,
        [(r['Name']||'').trim(), normPhone(r['Mobile']||''), d, (r['Call Transcript']||'').trim()]
      );
    }

    await pool.query(`INSERT INTO meta VALUES ('last_calls_upload',$1) ON CONFLICT (key) DO UPDATE SET value=$1`,
      [new Date().toISOString()]);

    res.json({ ok: true, count: rows.length });
  } catch(e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ─── Main data API ────────────────────────────────────────────────────────────
app.get('/api/data', async (req, res) => {
  try {
    const { rows: orders } = await pool.query(
      `SELECT * FROM orders ORDER BY created_at ASC`
    );
    const { rows: calls }  = await pool.query(
      `SELECT * FROM calls ORDER BY call_date ASC`
    );
    const { rows: meta }   = await pool.query(`SELECT * FROM meta`);

    const metaMap = Object.fromEntries(meta.map(m => [m.key, m.value]));

    // Build members
    const members = {};
    for (const o of orders) {
      if (!members[o.email]) {
        members[o.email] = {
          email: o.email, name: o.name, phone: o.phone,
          city: o.city, zip: o.zip, orders: []
        };
      }
      members[o.email].orders.push({
        order_name: o.order_name,
        date: o.created_at?.toISOString?.()?.slice(0,10) || o.created_at,
        total: parseFloat(o.total), refunded: parseFloat(o.refunded),
        net: parseFloat(o.total) - parseFloat(o.refunded),
        status: o.financial_status, items: o.items
      });
    }

    // Sort orders per member
    for (const m of Object.values(members)) {
      m.orders.sort((a,b) => a.date.localeCompare(b.date));
    }

    // Build phone index for call matching
    const phoneIndex = {};
    for (const [email, m] of Object.entries(members)) {
      if (m.phone) phoneIndex[m.phone] = email;
    }

    // Match calls to members
    for (const c of calls) {
      const mob = c.mobile;
      let email = phoneIndex[mob];
      if (!email && mob?.length >= 10) {
        const last10 = mob.slice(-10);
        for (const [ph, em] of Object.entries(phoneIndex)) {
          if (ph.slice(-10) === last10) { email = em; break; }
        }
      }
      if (!email) continue;
      const m = members[email];
      const callDate = c.call_date?.toISOString?.()?.slice(0,10) || c.call_date;
      const ordersAfter = m.orders.filter(o => o.date > callDate);
      const reordered   = ordersAfter.length > 0;
      let days = null;
      if (reordered) {
        days = Math.round((new Date(ordersAfter[0].date) - new Date(callDate)) / 86400000);
      }
      m.call = {
        date: callDate,
        transcript: c.transcript,
        reordered_after: reordered,
        days_to_reorder: days,
        reorder_date: reordered ? ordersAfter[0].date : null
      };
    }

    // Stats per member
    const today = metaMap.last_upload
      ? metaMap.last_upload.slice(0,10)
      : new Date().toISOString().slice(0,10);

    for (const m of Object.values(members)) {
      const n = m.orders.length;
      const totalSpend = m.orders.reduce((s,o) => s + o.net, 0);
      const lastDate   = m.orders[m.orders.length-1].date;
      const daysSince  = Math.round((new Date(today) - new Date(lastDate)) / 86400000);
      const recency    = Math.max(0, 100 - daysSince * 2);
      const freq       = Math.min(100, n * 20);
      const mon        = Math.min(100, totalSpend / 100);
      const score      = recency*0.4 + freq*0.35 + mon*0.25;
      const tag = score>=80?'Champion':score>=60?'Loyal':score>=40?'Growing':daysSince>=38?'At Risk':'New';
      m.stats = {
        order_count: n, total_spend: Math.round(totalSpend*100)/100,
        days_since_last: daysSince, tag,
        first_order_date: m.orders[0].date,
        last_order_date: lastDate
      };
    }

    // Aggregates
    const memberList = Object.values(members);
    const totalRevenue = memberList.reduce((s,m) => s + m.stats.total_spend, 0);
    const totalOrders  = memberList.reduce((s,m) => s + m.stats.order_count, 0);
    const repeatMembers = memberList.filter(m => m.stats.order_count >= 2).length;

    // Monthly revenue
    const monthlyRev = {};
    for (const o of orders) {
      const month = (o.created_at?.toISOString?.()?.slice(0,7) || o.created_at?.toString?.()?.slice(0,7));
      if (!monthlyRev[month]) monthlyRev[month] = { revenue: 0, orders: 0 };
      monthlyRev[month].revenue += parseFloat(o.total) - parseFloat(o.refunded);
      monthlyRev[month].orders++;
    }

    // Product summary
    const productSummary = {};
    for (const o of orders) {
      for (const item of (o.items || [])) {
        if (!item.is_pp) continue;
        if (!productSummary[item.name]) productSummary[item.name] = { orders:0, qty:0, revenue:0 };
        productSummary[item.name].orders++;
        productSummary[item.name].qty += item.qty;
        productSummary[item.name].revenue += item.qty * item.price;
      }
    }

    // Zip counts
    const zipCounts = {};
    for (const m of memberList) {
      if (m.zip?.startsWith('56')) zipCounts[m.zip] = (zipCounts[m.zip]||0) + 1;
    }

    // Tag counts
    const tagCounts = {};
    for (const m of memberList) {
      tagCounts[m.stats.tag] = (tagCounts[m.stats.tag]||0) + 1;
    }

    // Call impact
    const calledMembers    = memberList.filter(m => m.call);
    const reorderedMembers = calledMembers.filter(m => m.call.reordered_after);
    const mayCallCount     = calledMembers.filter(m => m.call.date >= '2026-05-01' && !m.call.reordered_after).length;
    const aprilTotal       = calledMembers.length - mayCallCount;
    const daysList         = reorderedMembers.map(m => m.call.days_to_reorder).filter(d => d !== null);

    const callImpact = {
      total_calls: calls.length,
      matched: calledMembers.length,
      reordered_count: reorderedMembers.length,
      conversion_rate: calledMembers.length ? Math.round(reorderedMembers.length/calledMembers.length*1000)/10 : 0,
      april_conversion_rate: aprilTotal ? Math.round(reorderedMembers.length/aprilTotal*1000)/10 : 0,
      avg_days_to_reorder: daysList.length ? Math.round(daysList.reduce((a,b)=>a+b,0)/daysList.length*10)/10 : null,
      fastest_reorder_days: daysList.length ? Math.min(...daysList) : null,
      may_calls_count: mayCallCount,
      reordered_members: reorderedMembers.map(m=>({name:m.name,call_date:m.call.date,reorder_date:m.call.reorder_date,days:m.call.days_to_reorder})),
      pending_members: calledMembers.filter(m=>!m.call.reordered_after&&m.call.date<'2026-05-01').map(m=>({name:m.name,call_date:m.call.date,phone:m.phone}))
    };

    res.json({
      members: memberList,
      monthly_revenue: monthlyRev,
      product_summary: productSummary,
      zip_counts: zipCounts,
      tag_counts: tagCounts,
      call_impact: callImpact,
      today,
      total_revenue: Math.round(totalRevenue*100)/100,
      total_members: memberList.length,
      repeat_members: repeatMembers,
      avg_order_value: totalOrders ? Math.round(totalRevenue/totalOrders*100)/100 : 0,
      last_upload: metaMap.last_upload || null,
      last_calls_upload: metaMap.last_calls_upload || null
    });

  } catch(e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// ─── Health check ─────────────────────────────────────────────────────────────
app.get('/api/health', (req, res) => res.json({ ok: true, time: new Date().toISOString() }));

// ─── Serve dashboard for all other routes ────────────────────────────────────
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

// ─── Start ────────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
setupDB().then(() => {
  app.listen(PORT, () => console.log(`Prakriti server running on port ${PORT}`));
});
