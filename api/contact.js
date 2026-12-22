const crypto = require('crypto');
const nodemailer = require('nodemailer');
const { redis, rateLimit, logSecurityEvent } = require('./_auth');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
// The form sends a confirmation to whatever address was typed in, so these limits keep it from being used to spam others
const CONFIRM_PER_ADDRESS_SECONDS = 24 * 60 * 60;
const CONFIRM_DAILY_LIMIT = 30;

// True when this address may get a confirmation now; the address is stored only as a hash
async function mayConfirm(req, email) {
  const hash = crypto.createHash('sha256').update(email.toLowerCase()).digest('hex');
  const first = await redis.set(`contact_confirm:${hash}`, 1, { nx: true, ex: CONFIRM_PER_ADDRESS_SECONDS });
  if (first !== 'OK') return false;
  const dayKey = `contact_confirm_count:${new Date().toISOString().split('T')[0]}`;
  const n = await redis.incr(dayKey);
  if (n === 1) await redis.expire(dayKey, 2 * 24 * 60 * 60);
  if (n === CONFIRM_DAILY_LIMIT + 1) await logSecurityEvent('contact_confirm_limit', req, { limit: CONFIRM_DAILY_LIMIT });
  return n <= CONFIRM_DAILY_LIMIT;
}

function field(value, max) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, max);
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const body = req.body || {};
  const name = field(body.name, 100);
  const email = field(body.email, 200);
  const phone = field(body.phone, 40);
  const tarif = field(body.tarif, 50);
  const note = String(body.note ?? '').trim().slice(0, 2000);
  if (!name || !EMAIL_RE.test(email)) return res.status(400).json({ error: 'Vyplňte prosím jméno a platný email.' });
  // Hidden field people never see; a bot that fills it gets a normal-looking answer and nothing is sent
  if (String(body.website ?? '').trim()) return res.status(200).json({ success: true });

  try {
    if (!(await rateLimit(req, 'contact', 5, 60 * 60))) {
      return res.status(429).json({ error: 'Odeslali jste příliš mnoho žádostí. Zkuste to prosím později.' });
    }

    const lines = [
      `Jméno: ${name}`,
      `Email: ${email}`,
      phone ? `Telefon: ${phone}` : null,
      tarif ? `Zvolený tarif: ${tarif}` : null,
      note ? `\nPoznámka:\n${note}` : null,
    ].filter(Boolean).join('\n');

    const transporter = nodemailer.createTransport({
      host: 'smtp.gmail.com',
      port: 465,
      secure: true,
      auth: {
        user: process.env.CONTACT_EMAIL,
        pass: process.env.CONTACT_PASSWORD,
      },
    });

    await transporter.sendMail({
      from: process.env.CONTACT_EMAIL,
      to: 'info@wiseagent.cz',
      subject: `Žádost o konzultaci — ${name}`,
      text: `Nová žádost o konzultaci přes wiseagent.cz/objednat\n\n${lines}`,
    });

    try {
      if (!(await mayConfirm(req, email))) return res.status(200).json({ success: true });
      await transporter.sendMail({
        from: process.env.CONTACT_EMAIL,
        to: email,
        subject: 'Wise Agent — žádost o konzultaci přijata',
        text: `Dobrý den,\n\nobdrželi jsme vaši žádost o konzultaci. Ozveme se vám do 24 hodin.\n\nS pozdravem\nTým Wise Agent\ninfo@wiseagent.cz | wiseagent.cz`,
      });
    } catch (_) {}

    return res.status(200).json({ success: true });
  } catch (e) {
    console.error('contact error:', e);
    return res.status(500).json({ error: 'Žádost se nepodařilo odeslat.' });
  }
};
