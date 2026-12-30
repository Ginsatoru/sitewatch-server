// Telegram alerts. Needs TELEGRAM_TOKEN and TELEGRAM_CHAT in .env, does nothing without them.
// Run "node --env-file=.env telegram.js" to list chat IDs, or to send a test once TELEGRAM_CHAT is set.
const TOKEN = process.env.TELEGRAM_TOKEN;
const CHAT = process.env.TELEGRAM_CHAT;

async function call(method, body = {}) {
  const res = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
  });
  const r = await res.json();
  if (!r.ok) throw Object.assign(new Error(r.description), { wait: r.parameters?.retry_after });
  return r.result;
}

// Tries 3 times, never throws: a Telegram problem must not affect monitoring
async function send(text) {
  if (!TOKEN || !CHAT) return;
  for (let i = 1; i <= 3; i++) {
    try {
      return await call('sendMessage', { chat_id: CHAT, text, link_preview_options: { is_disabled: true } });
    } catch (err) {
      console.error('Telegram failed:', err.message);
      if (i < 3) await new Promise((r) => setTimeout(r, (err.wait || i * 5) * 1000));
    }
  }
}

// Adds the likely cause to an alert already sent, without a second notification
function addCause(msg, cause) {
  if (!msg?.message_id) return;
  call('editMessageText', { chat_id: CHAT, message_id: msg.message_id, text: `${msg.text}\n\nLikely cause: ${cause}`, link_preview_options: { is_disabled: true } })
    .catch((err) => console.error('Telegram failed:', err.message));
}

function took(ms) {
  const m = Math.max(1, Math.round(ms / 60000));
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

function alert({ type, monitor: m, reason, duration }) {
  if (type === 'down') return send(`🔴 ${m.name} is DOWN\n${reason || 'No response'}\n${m.url}`);
  if (type === 'up') return send(`🟢 ${m.name} is back online\nDown for ${took(duration)}\n${m.url}`);
  return send(`⏰ ${m.name} is still down and nobody has picked it up\n${m.url}`);
}

const ACK = { investigating: 'is looking into it', contacted: 'contacted the customer' };
function ack({ status, by, note, monitor: m }) {
  if (ACK[status]) return send(`👤 ${m.name}: ${by} ${ACK[status]}${note ? `\n${note}` : ''}`);
}

module.exports = { send, alert, ack, addCause };

if (require.main === module) {
  (async () => {
    if (!TOKEN) return console.log('Set TELEGRAM_TOKEN in .env first');
    if (CHAT) return console.log((await send('✅ SiteWatch is connected')) ? 'Test sent' : 'Test failed');
    const chats = new Map();
    for (const u of await call('getUpdates')) {
      const c = (u.message || u.my_chat_member)?.chat;
      if (c) chats.set(c.id, c.title || c.first_name);
    }
    if (!chats.size) return console.log('No chats yet: send /start to the bot, then run this again');
    for (const [id, name] of chats) console.log(`TELEGRAM_CHAT=${id}  (${name})`);
  })().catch((err) => console.error(err.message));
}