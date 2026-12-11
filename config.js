// Только ПУБЛИЧНЫЕ настройки. Пароли и service_role сюда не добавлять.
window.STUDIO_CONFIG = Object.freeze({
  supabaseUrl: 'https://ldgkaqiqpvkoqalanppo.supabase.co',
  supabaseAnonKey: 'sb_publishable_UKYHq_XfreK0JtyQp-ZClg_eHHq3SRU',
  turnstileSiteKey: '0x4AAAAAAGqy4O0nfuUejeZz',
  // Форма включена; сервер обязательно проверяет Turnstile и занятость времени.
  bookingEnabled: true
});
