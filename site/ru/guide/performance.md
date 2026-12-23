# Производительность

Ориентировочные цифры Chromium для документации и README — **не** регрессионные сюиты с soft-ceiling (`test:perf` / `bench:e2e`).

## Что измеряем

Последовательные put/get и index query через `createDatabase` (`mode: 'shared'`) против тех же операций на **Dexie** (IndexedDB в main thread). Отдельно измерена скорость доставки изменений в другую вкладку, но только для worker-sync-db: у Dexie этот путь не измерялся.

## Оговорки

- Одна машина и один прогон — абсолютные ops/s зависят от загрузки CPU; сравнивайте соотношения внутри одного прогона.
- Сравнение с Dexie касается только **CRUD в одной вкладке**. Dexie тоже обновляет данные между вкладками (`liveQuery`, начиная с версии 3.2), но здесь это не измерялось.
- worker-sync-db платит за **RPC + SharedWorker** на каждой операции; такова цена того, что хранилище, очередь и синхронизация живут в одном worker на все вкладки.

## Актуальный marketing-сниппет

Закоммиченные результаты `npm run bench:marketing` лежат в репозитории в [`docs/benchmarks/`](https://github.com/profyt/jubilant-journey/tree/main/docs/benchmarks).

| Нагрузка | worker-sync-db | Dexie (baseline) | Заметки |
|----------|----------------:|-----------------:|---------|
| Put throughput (200 sequential) | **2.69k ops/s** | **4.45k ops/s** | Same docs; WSD pays SharedWorker RPC |
| Get throughput (200 sequential) | **8.44k ops/s** | **14.18k ops/s** | Key lookup |
| Put latency p50 / p95 | 0.20 / 0.50 ms | 0.20 / 0.40 ms | Single-op samples (n=50) |
| Get latency p50 / p95 | 0.10 / 0.20 ms | 0.10 / 0.20 ms | Single-op samples (n=50) |
| Cross-tab fan-out (40 puts → 2nd tab) | **690 events/s** (58.0 ms wall) | не измерялось | Dexie тоже обновляет данные между вкладками (`liveQuery`), но здесь это не измерялось |

_Последний прогон: 2026-10-09 · Chromium (Playwright Desktop Chrome)_

## Интерактивные бенчи

В сборке демо также есть опциональные страницы бенчей (тот же деплой Pages):

- [Throughput bench](https://profyt.github.io/jubilant-journey/bench.html)
- [Marketing bench](https://profyt.github.io/jubilant-journey/marketing-bench.html)

Пересобирайте закоммиченные сниппеты после заметных изменений клиента/worker — см. [`docs/benchmarks/README.md`](https://github.com/profyt/jubilant-journey/blob/main/docs/benchmarks/README.md).
