const nodemailer = require('nodemailer');
const { redis } = require('./_auth');

// Emails the operator, at most once per throttle window for each key, so a recurring failure doesn't flood the inbox
async function notifyAdmin(key, subject, text, throttleSeconds = 6 * 60 * 60) {
  const throttleKey = `alert:${key}`;
  try {
    const first = await redis.set(throttleKey, 1, { nx: true, ex: throttleSeconds });
    if (first !== 'OK') return;
    const transporter = nodemailer.createTransport({
      host: 'smtp.gmail.com',
      port: 465,
      secure: true,
      auth: { user: process.env.CONTACT_EMAIL, pass: process.env.CONTACT_PASSWORD },
    });
    await transporter.sendMail({
      from: process.env.CONTACT_EMAIL,
      to: process.env.ALERT_EMAIL || 'info@wiseagent.cz',
      subject,
      text,
    });
  } catch (e) {
    console.error('Alert email failed:', e.message);
    await redis.del(throttleKey).catch(() => {});
  }
}

module.exports = { notifyAdmin };
