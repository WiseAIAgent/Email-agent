const { redis, getAuthContext, sendAuthError } = require('./_auth');
const { isModelAvailable } = require('./_anthropic');
const { notifyAdmin } = require('./_notify');

const MAX_RUN_AGE_HOURS = 26;

// Public health check for external monitoring: no client data, only whether the agent works
async function handleHealth(res) {
  const run = await redis.get('cron_last_run');
  let model = await redis.get('health:model');
  if (!model) {
    const available = await isModelAvailable();
    model = available === false ? 'missing' : 'ok';
    if (available !== null) await redis.set('health:model', model, { ex: 3600 });
  }

  // Problems the cron can't report itself: it never ran, or the model is gone
  const alertProblems = [];
  const ageHours = run ? (Date.now() - Date.parse(run.at)) / 36e5 : null;
  if (!run) alertProblems.push('Kontrola schránek zatím neproběhla.');
  else if (ageHours > MAX_RUN_AGE_HOURS) alertProblems.push(`Poslední kontrola schránek proběhla před ${Math.round(ageHours)} h.`);
  if (model === 'missing') alertProblems.push('Anthropic už hlavní AI model nenabízí, agent běží na záložním.');

  // Errors from the last run are still reported here, but the cron already emailed them, so no second alert
  const problems = [...alertProblems];
  if (run?.errors?.length) problems.push(`Poslední kontrola schránek skončila s chybami (${run.errors.length}).`);

  // Throttled, so callers of this public endpoint can't spam the inbox
  if (alertProblems.length > 0) {
    await notifyAdmin('health', 'Wise Agent: kontrola zjistila problém',
      `Kontrola wiseagent.cz našla tyto problémy:\n\n- ${alertProblems.join('\n- ')}\n\nPodrobnosti uvidíš v adminu (Poslední kontrola schránek) a ve Vercelu v Logs.`);
  }

  return res.status(200).json({ ok: problems.length === 0, problems, lastRunAt: run?.at || null });
}

const TRACKED_PAGES = new Set(['demo']);

function getDatesInRange(from, to) {
  const dates = [];
  const cur = new Date(from);
  cur.setUTCHours(0, 0, 0, 0);
  const end = new Date(to);
  end.setUTCHours(0, 0, 0, 0);
  while (cur <= end) {
    dates.push(cur.toISOString().split('T')[0]);
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return dates;
}

async function sumDailyCounter(prefix, period, cutoffs) {
  if (period === 'all') return (await redis.get(prefix)) || 0;
  const dates = getDatesInRange(cutoffs[period], new Date());
  if (dates.length === 0) return 0;
  const keys = dates.map(d => `${prefix}:${d}`);
  const values = await redis.mget(...keys);
  return values.reduce((sum, v) => sum + (parseInt(v) || 0), 0);
}

module.exports = async function handler(req, res) {
  if (req.method === 'POST') {
    const { page } = req.body || {};
    if (!TRACKED_PAGES.has(page)) return res.status(400).end();
    const today = new Date().toISOString().split('T')[0];
    await Promise.all([
      redis.incr(`page_views:${page}`),
      redis.incr(`page_views:${page}:${today}`),
    ]).catch(() => {});
    return res.status(204).end();
  }

  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  try {
    if (req.query?.health !== undefined) return await handleHealth(res);

    const auth = await getAuthContext(req);
    if (auth?.type !== 'admin') return sendAuthError(res, auth);

    const period = req.query?.period || 'all';
    const now = new Date();
    const cutoffs = {
      today: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())),
      week:  new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000),
      month: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
      year:  new Date(Date.UTC(now.getUTCFullYear(), 0, 1)),
    };
    const cutoff = cutoffs[period] || null;

    const clientIds = (await redis.get('client_index')) || [];
    const stats = [];

    for (const id of clientIds) {
      const client = await redis.get(`client:${id}`);
      if (!client) continue;

      const emailIds = (await redis.get(`email_index:${id}`)) || [];
      let pending = 0, sent = 0, ignored = 0, total = 0;

      for (const eid of emailIds) {
        const email = await redis.get(`email:${eid}`);
        if (!email) continue;
        if (cutoff && new Date(email.date || email.createdAt) < cutoff) continue;
        total++;
        if (email.status === 'pending') pending++;
        else if (email.status === 'sent') sent++;
        else if (email.status === 'ignored') ignored++;
      }

      const today = new Date().toISOString().split('T')[0];
      const dailyCount = (await redis.get(`daily_count:${id}:${today}`)) || 0;

      stats.push({
        id,
        companyName: client.companyName,
        industry: client.industry,
        active: client.active,
        email: client.email,
        total,
        pending,
        sent,
        ignored,
        dailyCount,
        dailyLimit: client.dailyLimit || 25
      });
    }

    const [demoVisits, demoRequests] = await Promise.all([
      sumDailyCounter('page_views:demo', period, cutoffs),
      sumDailyCounter('demo_requests', period, cutoffs),
    ]);

    const cronLastRun = await redis.get('cron_last_run');
    return res.status(200).json({ clients: stats, demoVisits, demoRequests, cronLastRun });
  } catch (e) {
    console.error('stats error:', e);
    return res.status(500).json({ error: 'Chyba serveru.' });
  }
}
