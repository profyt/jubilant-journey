export type Locale = 'en' | 'ru';

const STORAGE_KEY = 'wsd-demo-locale';

export function detectLocale(): Locale {
  if (typeof window === 'undefined') return 'en';
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored === 'en' || stored === 'ru') return stored;
  } catch {
    /* ignore quota / private mode */
  }
  const lang = window.navigator.language || '';
  return /^ru\b/i.test(lang) ? 'ru' : 'en';
}

export function persistLocale(locale: Locale): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, locale);
  } catch {
    /* ignore */
  }
}

const changesEn = (n: number) => (n === 1 ? '1 change' : `${n} changes`);
const pluralRu = new Intl.PluralRules('ru');
const changesRu = (n: number) =>
  `${n} ${{ one: 'правка', few: 'правки' }[pluralRu.select(n) as string] ?? 'правок'}`;

const en = {
  navAria: 'Site',
  navDocs: 'Docs',
  navExamples: 'Examples',
  navDemo: 'Demo',
  navStarter: 'Starter',
  langSwitcherAria: 'Language',
  pageTitle: 'worker-sync-db — live demo',
  metaDescription:
    'Live demo of worker-sync-db: two devices edit offline, sync through one server and merge their changes.',
  headline: 'Work offline. Sync with your own server.',
  lede: 'Two devices, each with its own local database. Turn off the network on one, edit on both, and turn it back on.',
  play: 'Show me',
  playing: 'Playing…',
  reset: 'Start over',
  docs: 'Documentation',
  story: [
    'Both devices have the same task.',
    'The phone lost its network. It renames the task: the edit is saved and waits in the queue.',
    'Meanwhile the laptop ticks the same task off.',
    'The network is back. The phone gets the tick, merges it with its own edit and sends the result.',
    'Both devices have the new name and the tick. Nothing was lost.',
  ],
  storyTask: 'Check the pump',
  storyRename: (title: string) => `${title} and the valve`,
  seeds: ['Check the pump', 'Photograph the meter', 'Sign the report'],
  devices: { phone: 'Phone', laptop: 'Laptop' },
  network: 'Network',
  synced: 'Everything is synced',
  sending: (n: number) => `Sending ${changesEn(n)}…`,
  offline: 'Offline. You can keep working',
  offlineWaiting: (n: number) => `Offline. ${changesEn(n)} waiting`,
  unsent: 'not sent',
  newTask: 'New task',
  add: 'Add',
  doneAria: (title: string) => `Done: ${title}`,
  removeAria: (title: string) => `Remove: ${title}`,
  titleAria: 'Task name',
  server: 'Server',
  stored: (n: number) => (n === 1 ? '1 task stored' : `${n} tasks stored`),
  logPush: (device: string, n: number) => `${device} sent ${changesEn(n)}`,
  logPull: (device: string, n: number) => `${device} received ${changesEn(n)}`,
  serverNote: 'Simulated in this browser. In your app this is your own API.',
  codeTitle: 'What the app has to do',
  codeLede:
    'Point the library at your API and say how to merge. The queue, retries, background worker and updates in other tabs are handled for you.',
  codeMore: 'More recipes',
  codeSource: 'Source of this demo',
  tabsHint: 'Open this page in a second tab: it shows the same two devices, live.',
  footer: 'MIT · npm package',
  bootTitle: 'Could not start the local database',
  bootHint: 'If you run from source, build the library at the repo root:',
};

export type Messages = typeof en;

const ru: Messages = {
  navAria: 'Навигация',
  navDocs: 'Документация',
  navExamples: 'Примеры',
  navDemo: 'Демо',
  navStarter: 'Starter',
  langSwitcherAria: 'Язык',
  pageTitle: 'worker-sync-db — живое демо',
  metaDescription:
    'Живое демо worker-sync-db: два устройства работают без сети, синхронизируются через один сервер и объединяют правки.',
  headline: 'Работает без сети. Синхронизируется с вашим сервером.',
  lede: 'Два устройства, у каждого своя локальная база. Отключите сеть на одном, внесите правки на обоих и включите сеть снова.',
  play: 'Показать',
  playing: 'Идёт показ…',
  reset: 'Начать заново',
  docs: 'Документация',
  story: [
    'На обоих устройствах одна и та же задача.',
    'Телефон потерял сеть. На нём переименовали задачу: правка сохранена и ждёт в очереди.',
    'Тем временем на ноутбуке ту же задачу отметили выполненной.',
    'Сеть вернулась. Телефон получает отметку, объединяет её со своей правкой и отправляет результат.',
    'На обоих устройствах и новое название, и отметка. Ничего не потерялось.',
  ],
  storyTask: 'Проверить насос',
  storyRename: (title) => `${title} и клапан`,
  seeds: ['Проверить насос', 'Снять показания счётчика', 'Подписать отчёт'],
  devices: { phone: 'Телефон', laptop: 'Ноутбук' },
  network: 'Сеть',
  synced: 'Всё синхронизировано',
  sending: (n) => `Отправляется: ${changesRu(n)}`,
  offline: 'Нет сети. Можно продолжать работу',
  offlineWaiting: (n) => `Нет сети. В очереди: ${changesRu(n)}`,
  unsent: 'не отправлено',
  newTask: 'Новая задача',
  add: 'Добавить',
  doneAria: (title) => `Выполнено: ${title}`,
  removeAria: (title) => `Удалить: ${title}`,
  titleAria: 'Название задачи',
  server: 'Сервер',
  stored: (n) => `Задач на сервере: ${n}`,
  logPush: (device, n) => `${device} отправил: ${changesRu(n)}`,
  logPull: (device, n) => `${device} получил: ${changesRu(n)}`,
  serverNote: 'Имитация в этом браузере. В вашем приложении здесь ваш API.',
  codeTitle: 'Что нужно от приложения',
  codeLede:
    'Укажите адреса своего API и правило слияния. Очередь, повторы, фоновый worker и обновление других вкладок библиотека берёт на себя.',
  codeMore: 'Другие рецепты',
  codeSource: 'Исходный код демо',
  tabsHint: 'Откройте страницу во второй вкладке: там те же два устройства, и всё обновляется сразу.',
  footer: 'MIT · npm-пакет',
  bootTitle: 'Не удалось запустить локальную базу',
  bootHint: 'Если запускаете из исходников, соберите библиотеку в корне репозитория:',
};

export const messages: Record<Locale, Messages> = { en, ru };
