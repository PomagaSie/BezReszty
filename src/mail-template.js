// Inline styles and table layout keep transactional mail readable across email clients.
const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

export function renderMail({ label, title, body, actionLabel, actionUrl, note, footer, footerUrl }) {
  const safe = escapeHtml;
  return `<!doctype html>
<html lang="pl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${safe(title)}</title></head>
<body style="margin:0;padding:0;background-color:#fffbf0;color:#203e33;font-family:Arial,Helvetica,sans-serif;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#fffbf0;"><tr><td align="center" style="padding:32px 16px;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:560px;">
<tr><td style="padding:0 4px 24px;color:#176b4b;font-size:25px;line-height:1.2;font-weight:800;letter-spacing:-0.6px;">BezReszty</td></tr>
<tr><td style="background-color:#ffffff;border:1px solid #dde5da;border-radius:20px;padding:32px 28px;">
<p style="margin:0 0 12px;color:#176b4b;font-size:11px;font-weight:700;letter-spacing:1.5px;text-transform:uppercase;">${safe(label)}</p>
<h1 style="margin:0 0 20px;color:#203e33;font-size:28px;line-height:1.2;letter-spacing:-0.5px;">${safe(title)}</h1>
<p style="margin:0 0 26px;color:#203e33;font-size:16px;line-height:1.7;white-space:pre-line;">${safe(body)}</p>
<table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr><td bgcolor="#176b4b" style="border-radius:999px;"><a href="${safe(actionUrl)}" style="display:inline-block;padding:15px 24px;color:#ffffff;font-size:15px;font-weight:700;line-height:20px;text-decoration:none;">${safe(actionLabel)} &rarr;</a></td></tr></table>
${note ? `<p style="margin:24px 0 0;color:#586960;font-size:13px;line-height:1.6;">${safe(note)}</p>` : ''}
<p style="margin:20px 0 0;color:#586960;font-size:13px;line-height:1.6;overflow-wrap:anywhere;word-break:break-all;">Jeśli przycisk nie działa, otwórz link:<br><a href="${safe(actionUrl)}" style="color:#176b4b;text-decoration:underline;">${safe(actionUrl)}</a></p>
</td></tr>
<tr><td style="padding:24px 4px 0;color:#586960;font-size:13px;line-height:1.6;"><strong style="color:#176b4b;">Dobro w całości</strong><br>${safe(footer)}${footerUrl ? ` <a href="${safe(footerUrl)}" style="color:#176b4b;text-decoration:underline;">Ustawienia powiadomień</a>` : ''}</td></tr>
</table></td></tr></table></body></html>`;
}
