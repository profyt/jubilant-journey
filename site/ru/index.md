---
layout: home
title: Документация
hero:
  name: worker-sync-db
  text: Offline-first IndexedDB для веб-приложений
  tagline: Синхронизирует данные в браузере с вашим API — надёжная очередь, повторы, одна синхронизация на все вкладки.
  actions:
    - theme: brand
      text: Быстрый старт
      link: /ru/guide/getting-started
    - theme: alt
      text: Живое демо
      link: https://profyt.github.io/jubilant-journey/
    - theme: alt
      text: Примеры
      link: /ru/examples/typescript
features:
  - title: Локальное хранилище
    details: Типизированные коллекции в IndexedDB — CRUD, индексы и soft delete. Офлайн работает из коробки.
  - title: Одна синхронизация на все вкладки
    details: Один SharedWorker на приложение синхронизирует данные и рассылает изменения подписанным вкладкам. Если SharedWorker нет, вкладки используют свои worker и BroadcastChannel.
  - title: Свой бэкенд
    details: Адаптеры push/pull или простые REST URL, упорядоченная очередь, повторы и загрузка по курсору. Облачный сервис синхронизации не нужен.
  - title: React по желанию
    details: Опциональные хуки из worker-sync-db/react — useQuery, useSubscribe, useSyncStatus (peer React 18+).
---

<script setup>
import { withBase } from 'vitepress';
</script>

<a class="demo-shot" href="https://profyt.github.io/jubilant-journey/">
  <picture>
    <source :srcset="withBase('/demo-ru.png')" media="(prefers-reduced-motion: reduce)">
    <img src="/demo-ru.webp" width="1100" height="455" alt="Демо: на телефоне без сети меняют задачу, на ноутбуке её отмечают выполненной; когда сеть возвращается, обе правки есть на обоих устройствах">
  </picture>
</a>

## Быстрые ссылки

<div class="site-cta-row">
  <a class="primary" href="./guide/getting-started">Быстрый старт</a>
  <a href="./guide/api">Обзор API</a>
  <a href="./guide/recipes">Рецепты</a>
  <a href="./guide/react">React-хуки</a>
  <a href="./guide/sync">Свой бэкенд (BYO sync)</a>
  <a href="https://profyt.github.io/jubilant-journey/">Открыть демо</a>
  <a href="https://www.npmjs.com/package/worker-sync-db">npm · worker-sync-db</a>
  <a href="https://profyt.github.io/jubilant-journey/llms.txt">llms.txt (для агентов)</a>
</div>

## Установка

```bash
npm install worker-sync-db
```

```typescript
import {
  createDatabase,
  defineSchema,
  sharedWorkerUrl,
  dedicatedWorkerUrl,
} from 'worker-sync-db';

const schema = defineSchema({
  todos: { keyPath: 'id', indexes: { byStatus: 'status' } },
});

const db = await createDatabase({
  schema,
  dbName: 'my-app',
  sharedWorker: sharedWorkerUrl,
  dedicatedWorker: dedicatedWorkerUrl,
});

await db.put('todos', { id: '1', title: 'Buy milk', status: 'open' });
```

Дальше — [быстрый старт](/ru/guide/getting-started) или [живое демо](https://profyt.github.io/jubilant-journey/) в двух вкладках браузера.
