// Native Web APIs only. Secrets are read at runtime, never copied into public/.
export async function handleBooking(request, env, fetcher = fetch) {
  const reply = (status, data) => Response.json(data, {
    status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
  });
  if (request.method !== 'POST') return reply(405, { error: 'Разрешён только POST.' });
  const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, TURNSTILE_SECRET_KEY, SITE_ORIGIN, BOOKING_ENABLED } = env;
  if (BOOKING_ENABLED !== 'true') return reply(503, { error: 'Онлайн-запись пока закрыта. Позвоните мастеру.' });
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !TURNSTILE_SECRET_KEY || !SITE_ORIGIN) {
    return reply(503, { error: 'Запись ещё не настроена. Свяжитесь с мастером.' });
  }
  let origin;
  try { origin = new URL(SITE_ORIGIN).origin; } catch { return reply(503, { error: 'Ошибка настройки сайта.' }); }
  if (request.headers.get('origin') !== origin) return reply(403, { error: 'Откройте форму на сайте студии.' });
  if (!(request.headers.get('content-type') || '').startsWith('application/json')) return reply(415, { error: 'Нужен JSON.' });
  if (Number(request.headers.get('content-length')) > 8192) return reply(413, { error: 'Слишком большой запрос.' });
  let input;
  try {
    const text = await request.text();
    if (new TextEncoder().encode(text).length > 8192) return reply(413, { error: 'Слишком большой запрос.' });
    input = JSON.parse(text);
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error();
  } catch { return reply(400, { error: 'Не удалось прочитать форму.' }); }
  if (input.website) return reply(400, { error: 'Не удалось проверить форму.' });
  if (typeof input.token !== 'string' || !input.token || input.token.length > 2048) {
    return reply(400, { error: 'Пройдите проверку «Я не робот».' });
  }
  const booking = {};
  for (const [key, max] of Object.entries({ name: 80, contact: 100, note: 600, serviceId: 100, date: 10, requestId: 36 })) {
    if (typeof input[key] !== 'string' || input[key].length > max) return reply(400, { error: 'Проверьте поля записи.' });
    booking[key] = input[key].trim();
  }
  if (!booking.name || !booking.contact || !/^\d{4}-\d{2}-\d{2}$/.test(booking.date) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(booking.requestId) ||
      !Number.isInteger(input.start) || input.start < 0 || input.start >= 1440 || input.consent !== true) {
    return reply(400, { error: 'Проверьте имя, контакт, дату и согласие.' });
  }
  booking.start = input.start;
  booking.manual = false; // Клиент не может выдать себя за мастера.
  try {
    const verification = await fetcher('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: TURNSTILE_SECRET_KEY, response: input.token }),
      signal: AbortSignal.timeout(10000)
    });
    const check = await verification.json();
    if (!verification.ok || !check.success || check.hostname !== new URL(origin).hostname || check.action !== 'booking') {
      return reply(400, { error: 'Проверка истекла. Пройдите её ещё раз.' });
    }
    const response = await fetcher(`${SUPABASE_URL.replace(/\/$/, '')}/rest/v1/rpc/studio_book`, {
      method: 'POST',
      headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, ...(!SUPABASE_SERVICE_ROLE_KEY.startsWith('sb_secret_') ? { Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` } : {}), 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_input: booking }), signal: AbortSignal.timeout(12000)
    });
    const result = await response.json();
    if (!response.ok) {
      if (result.code === 'P0001') return reply(409, { error: result.message });
      if (result.code === '23P01' || result.code === '23505') return reply(409, { error: 'Это время уже заняли. Выберите другое.' });
      return reply(503, { error: 'База временно недоступна. Позвоните мастеру.' });
    }
    return reply(200, result);
  } catch {
    // Не утверждаем, что запись не создана: ответ мог потеряться после сохранения.
    return reply(503, { error: 'Ответ не получен. Повторите отправку с теми же данными или уточните у мастера.' });
  }
}

export default async request => handleBooking(request, process.env);
