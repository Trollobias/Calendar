import { formatBriefingDigestText } from './briefing.ts';
import { getSettings, type SqliteDb } from './db.ts';
import type { MorningBriefing } from '../shared/types.ts';

export interface TelegramDeliveryResult {
  sent: boolean;
  channel: 'telegram' | 'preview';
  message: string;
  preview_text: string;
}

export async function deliverMorningBriefing(
  db: SqliteDb,
  briefing: MorningBriefing
): Promise<TelegramDeliveryResult> {
  const settings = getSettings(db);
  const text = formatBriefingDigestText(briefing);
  const token = (process.env.TELEGRAM_BOT_TOKEN ?? '').trim();
  const chatId = (settings.telegram_chat_id || process.env.TELEGRAM_CHAT_ID || '').trim();
  const now = new Date().toISOString();

  if (!token || !chatId) {
    return {
      sent: false,
      channel: 'preview',
      message:
        'Telegram credentials are not configured yet (set TELEGRAM_BOT_TOKEN in server env and Chat ID in Settings). Generated digest preview below.',
      preview_text: text,
    };
  }

  const endpoint = `https://api.telegram.org/bot${token}/sendMessage`;
  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      disable_web_page_preview: true,
    }),
  });

  if (!resp.ok) {
    const errBody = await resp.text().catch(() => '');
    db.prepare(`
      INSERT INTO briefing_logs (date_key, delivered_at, channel, status, summary)
      VALUES (?, ?, 'telegram', 'failed', ?)
      ON CONFLICT(date_key) DO UPDATE SET delivered_at = excluded.delivered_at, status = excluded.status, summary = excluded.summary
    `).run(briefing.date_key, now, `HTTP ${resp.status}: ${errBody.slice(0, 120)}`);

    throw new Error(`Telegram API returned HTTP ${resp.status}`);
  }

  db.prepare(`
    INSERT INTO briefing_logs (date_key, delivered_at, channel, status, summary)
    VALUES (?, ?, 'telegram', 'sent', ?)
    ON CONFLICT(date_key) DO UPDATE SET delivered_at = excluded.delivered_at, status = excluded.status, summary = excluded.summary
  `).run(briefing.date_key, now, text.slice(0, 200));

  return {
    sent: true,
    channel: 'telegram',
    message: `Briefing delivered via Telegram for ${briefing.date_key}`,
    preview_text: text,
  };
}
