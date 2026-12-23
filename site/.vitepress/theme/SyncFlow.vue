<script setup lang="ts">
import { computed } from 'vue';

const props = defineProps<{ lang?: 'ru' }>();
const t = computed(() =>
  props.lang === 'ru'
    ? {
        label:
          'Вкладки пишут в общий SharedWorker. Он хранит данные в IndexedDB, рассылает изменения вкладкам, отправляет очередь на ваш API и загружает оттуда правки других устройств.',
        tab: 'Вкладка',
        write: 'запись',
        change: 'изменения',
        once: 'один на все вкладки',
        queue: 'Очередь правок',
        api: 'Ваш API',
        others: 'Другие устройства',
      }
    : {
        label:
          'Tabs write to one SharedWorker. It stores data in IndexedDB, sends changes to the tabs, pushes the queue to your API and pulls edits made on other devices.',
        tab: 'Tab',
        write: 'write',
        change: 'changes',
        once: 'one for all tabs',
        queue: 'Queue of edits',
        api: 'Your API',
        others: 'Other devices',
      },
);
</script>

<template>
  <div class="sync-flow" tabindex="0">
    <svg viewBox="0 0 700 270" role="img" :aria-label="t.label">
      <defs>
        <marker id="sync-flow-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M0 0 8 4 0 8z" />
        </marker>
      </defs>
      <g class="box">
        <rect x="10" y="55" width="120" height="50" rx="6" />
        <rect x="10" y="165" width="120" height="50" rx="6" />
        <rect class="worker" x="235" y="20" width="210" height="230" rx="8" />
        <rect x="255" y="85" width="170" height="55" rx="6" />
        <rect x="255" y="175" width="170" height="55" rx="6" />
        <rect class="api" x="545" y="85" width="145" height="55" rx="6" />
        <rect x="545" y="195" width="145" height="50" rx="6" />
      </g>
      <g class="text">
        <text x="70" y="85">{{ t.tab }} 1</text>
        <text x="70" y="195">{{ t.tab }} 2</text>
        <text class="strong" x="340" y="46">SharedWorker</text>
        <text class="note" x="340" y="66">{{ t.once }}</text>
        <text x="340" y="117">IndexedDB</text>
        <text x="340" y="207">{{ t.queue }}</text>
        <text class="strong" x="617" y="117">{{ t.api }}</text>
        <text x="617" y="225">{{ t.others }}</text>
      </g>
      <g class="line" marker-end="url(#sync-flow-arrow)">
        <path d="M130 72H228" />
        <path d="M235 92H137" />
        <path d="M235 190H137" />
        <path d="M340 140V168" />
        <path d="M425 202H485V128H538" />
        <path d="M545 100H432" />
        <path d="M617 140V188" marker-start="url(#sync-flow-arrow)" />
      </g>
      <g class="text note">
        <text x="181" y="63">{{ t.write }}</text>
        <text x="181" y="110">{{ t.change }}</text>
        <text x="181" y="181">{{ t.change }}</text>
        <text x="495" y="91">pull</text>
        <text x="509" y="172">push</text>
      </g>
    </svg>
  </div>
</template>

<style scoped>
.sync-flow {
  margin: 1.5rem 0;
  overflow-x: auto;
}
svg {
  width: 100%;
  min-width: 560px;
  height: auto;
}
.box rect {
  fill: var(--vp-c-bg-elv);
  stroke: var(--vp-c-text-3);
}
.box .worker {
  fill: var(--vp-c-bg-soft);
  stroke: var(--vp-c-brand-1);
  stroke-width: 1.5;
}
.box .api {
  stroke: var(--wsd-amber);
  stroke-width: 1.5;
}
.line path {
  fill: none;
  stroke: var(--vp-c-text-2);
  stroke-width: 1.5;
}
marker path {
  fill: var(--vp-c-text-2);
}
text {
  fill: var(--vp-c-text-1);
  font-size: 14px;
  text-anchor: middle;
}
.strong {
  font-weight: 700;
}
.note,
.note text {
  fill: var(--vp-c-text-2);
  font-size: 12.5px;
}
</style>
