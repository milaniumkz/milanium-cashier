const root = '/account/whatsapp-workspace/channel';
const get = id => document.getElementById(id);
let timer;
let qrUrl;
let pairing = false;
let lastQR = 0;

async function request(path = '', method = 'GET') {
  const response = await fetch(root + path, { cache: 'no-store', method });
  if (response.ok) return path === '/qr' ? response.blob() : response.json();
  const body = await response.json();
  const error = new Error(body.error?.message || 'Подключение недоступно.');
  error.status = response.status;
  throw error;
}

function clearCode() {
  get('code').hidden = true;
  get('qr').removeAttribute('src');
  if (qrUrl) URL.revokeObjectURL(qrUrl);
  qrUrl = undefined;
  lastQR = 0;
}

function errorState(error) {
  clearCode();
  get('status').textContent = error.message;
  get('login').hidden = error.status !== 401;
  get('pair').hidden = error.status === 401 || error.status === 403;
  get('pair').disabled = false;
}

async function update() {
  clearTimeout(timer);
  try {
    const { state } = await request();
    get('login').hidden = true;
    get('open').hidden = state !== 'connected';
    get('pair').hidden = ['connected', 'qr', 'connecting'].includes(state);
    get('pair').disabled = false;
    get('pair').textContent = state === 'offline' ? 'Возобновить подключение' : 'Показать QR';
    const labels = {
      disconnected: 'WhatsApp ещё не подключён.',
      connecting: 'Подключаемся к WhatsApp…',
      qr: 'Отсканируйте QR в приложении WhatsApp.',
      connected: 'WhatsApp подключён.',
      offline: 'Аккаунт сохранён. Возобновите подключение.',
      expired: 'Время подключения истекло. Запросите новый QR.',
      error: 'Подключение прервалось. Попробуйте снова.'
    };
    get('status').textContent = labels[state];
    if (state !== 'qr') clearCode();
    if (state === 'qr' && Date.now() - lastQR >= 5000) {
      try {
        const image = await request('/qr');
        clearCode();
        qrUrl = URL.createObjectURL(image);
        get('qr').src = qrUrl;
        get('code').hidden = false;
        lastQR = Date.now();
      } catch (error) {
        if (error.status !== 409) throw error;
      }
    }
    if (state === 'connecting' || state === 'qr') timer = setTimeout(update, 2200);
  } catch (error) {
    errorState(error);
  }
}

get('pair').onclick = async () => {
  if (pairing) return;
  pairing = true;
  get('pair').disabled = true;
  get('status').textContent = 'Подключаемся к WhatsApp…';
  try {
    await request('', 'POST');
    await update();
  } catch (error) {
    errorState(error);
  } finally {
    pairing = false;
  }
};
update();
