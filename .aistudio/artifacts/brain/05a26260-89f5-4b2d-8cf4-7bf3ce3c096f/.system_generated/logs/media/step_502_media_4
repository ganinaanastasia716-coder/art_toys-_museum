// Вспомогательные функции для блока «Выставки» на главной: даты по-русски и статус (прошла / идёт / скоро).
const MONTHS = ['января','февраля','марта','апреля','мая','июня','июля','августа','сентября','октября','ноября','декабря'];
const ISO = /^\d{4}-\d{2}-\d{2}$/;

export function isIsoDate(v) {
  if (!ISO.test(String(v || ''))) return false;
  const d = new Date(v + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

function parts(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return { y, m: m - 1, d };
}

export function formatDateRange(start, end) {
  if (!isIsoDate(start)) return '';
  const a = parts(start);
  if (!isIsoDate(end) || end === start) return `${a.d} ${MONTHS[a.m]} ${a.y}`;
  const b = parts(end);
  if (a.y === b.y && a.m === b.m) return `${a.d}–${b.d} ${MONTHS[a.m]} ${a.y}`;
  if (a.y === b.y) return `${a.d} ${MONTHS[a.m]} – ${b.d} ${MONTHS[b.m]} ${a.y}`;
  return `${a.d} ${MONTHS[a.m]} ${a.y} – ${b.d} ${MONTHS[b.m]} ${b.y}`;
}

export function exhibitionStatus(start, end, today = new Date().toISOString().slice(0, 10)) {
  const last = isIsoDate(end) ? end : start;
  if (last < today) return { status: 'past', label: 'Прошла' };
  if (start <= today) return { status: 'now', label: 'Идёт сейчас' };
  return { status: 'soon', label: 'Скоро' };
}

// Ник (@name), ссылка на Instagram или любой другой адрес -> кликабельная ссылка и подпись
export function handleLink(raw) {
  const h = String(raw || '').trim();
  if (!h) return { url: '', label: '' };
  const ig = h.match(/^(?:https?:\/\/)?(?:www\.)?instagram\.com\/([A-Za-z0-9._]+)/i);
  if (ig) return { url: `https://www.instagram.com/${ig[1]}`, label: `@${ig[1]}` };
  if (/^https?:\/\//i.test(h)) return { url: h, label: h.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '') };
  const nick = h.replace(/^@/, '').replace(/[^A-Za-z0-9._]/g, '');
  return nick ? { url: `https://www.instagram.com/${nick}`, label: `@${nick}` } : { url: '', label: h };
}

export function toExhibitionView(item) {
  const st = exhibitionStatus(item.date_start, item.date_end);
  const link = handleLink(item.handle);
  const view = {
    id: item.id,
    title: item.title || '',
    city: item.city || '',
    note: item.note || '',
    handle: item.handle || '',
    handle_url: link.url,
    handle_label: link.label,
    date_start: item.date_start || '',
    date_end: item.date_end || '',
    date_text: formatDateRange(item.date_start, item.date_end),
    status: st.status,
    status_label: st.label,
    photo_path: item.photo_path || '',
    photo_url: item.photo_path ? `/photos/${item.photo_path}` : ''
  };
  view.json = JSON.stringify({ id: view.id, title: view.title, city: view.city, note: view.note, handle: view.handle, date_start: view.date_start, date_end: view.date_end, has_photo: Boolean(view.photo_path) });
  return view;
}

// Разбор формы хранителя. Возвращает { data } или { error }.
export function parseExhibitionForm(body = {}) {
  const title = String(body.title || '').trim();
  if (!title) return { error: 'Укажите название выставки.' };
  const date_start = String(body.date_start || '').trim();
  if (!isIsoDate(date_start)) return { error: 'Укажите дату начала.' };
  const date_end = String(body.date_end || '').trim();
  if (date_end && !isIsoDate(date_end)) return { error: 'Дата окончания указана неверно.' };
  if (date_end && date_end < date_start) return { error: 'Дата окончания раньше даты начала.' };
  return {
    data: {
      title: title.slice(0, 160),
      city: String(body.city || '').trim().slice(0, 80),
      note: String(body.note || '').trim().slice(0, 300),
      handle: String(body.handle || '').trim().slice(0, 80),
      date_start,
      date_end: date_end || ''
    }
  };
}

// ---------- Новые поступления (блок на главной) ----------
export function toArrivalView(item) {
  const view = {
    id: item.id,
    title: item.title || '',
    note: item.note || '',
    photo_path: item.photo_path || '',
    photo_url: item.photo_path ? `/photos/${item.photo_path}` : ''
  };
  view.json = JSON.stringify({ id: view.id, title: view.title, note: view.note, has_photo: Boolean(view.photo_path) });
  return view;
}

export function parseArrivalForm(body = {}) {
  const title = String(body.title || '').trim();
  if (!title) return { error: 'Укажите название игрушки.' };
  return { data: { title: title.slice(0, 120), note: String(body.note || '').trim().slice(0, 200) } };
}
