---
layout: home
title: Documentation
hero:
  name: worker-sync-db
  text: Offline-first IndexedDB for web apps
  tagline: Keeps browser data in sync with your own API — durable queue, retries, one sync runner for all tabs.
  actions:
    - theme: brand
      text: Get started
      link: /guide/getting-started
    - theme: alt
      text: Live demo
      link: https://profyt.github.io/jubilant-journey/
    - theme: alt
      text: Examples
      link: /examples/typescript
features:
  - title: Local-first storage
    details: Typed collections in IndexedDB with CRUD, indexes, and soft deletes — works offline by default.
  - title: One sync runner for all tabs
    details: One SharedWorker per app name runs sync and sends changes to every subscribed tab. Without SharedWorker, tabs use dedicated workers and BroadcastChannel.
  - title: Bring-your-own backend
    details: Push/pull adapters or simple REST URLs, with an ordered queue, retries and cursor pulls. No sync SaaS required.
  - title: React when you want it
    details: Optional worker-sync-db/react hooks — useQuery, useSubscribe, useSyncStatus — peer React 18+.
---

<script setup>
import { withBase } from 'vitepress';
</script>

<a class="demo-shot" href="https://profyt.github.io/jubilant-journey/">
  <picture>
    <source :srcset="withBase('/demo-en.png')" media="(prefers-reduced-motion: reduce)">
    <img src="/demo-en.webp" width="1100" height="455" alt="Demo: a phone edits a task offline while a laptop ticks it off; after the network returns both devices have both edits">
  </picture>
</a>

## Quick links

<div class="site-cta-row">
  <a class="primary" href="./guide/getting-started">Getting started</a>
  <a href="./guide/api">API overview</a>
  <a href="./guide/recipes">Recipes</a>
  <a href="./guide/react">React hooks</a>
  <a href="./guide/sync">Remote sync</a>
  <a href="https://profyt.github.io/jubilant-journey/">Open live demo</a>
  <a href="https://www.npmjs.com/package/worker-sync-db">npm · worker-sync-db</a>
  <a href="https://profyt.github.io/jubilant-journey/llms.txt">llms.txt (agents)</a>
</div>

## Install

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

Continue in [Getting started](/guide/getting-started) or try the [live demo](https://profyt.github.io/jubilant-journey/) in two browser tabs.
