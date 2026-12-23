import {
  defineCollection,
  defineSchema,
  type DocInput,
  type InferDoc,
} from 'worker-sync-db';

export const schema = defineSchema({
  tasks: defineCollection<{
    id: string;
    title: string;
    done: boolean;
    createdAt: number;
    /** When each field was last edited, so that edits can be merged by field. */
    titleAt: number;
    doneAt: number;
  }>({ keyPath: 'id' }),
});

export type Task = InferDoc<typeof schema, 'tasks'>;
export type TaskInput = DocInput<typeof schema, 'tasks'>;

export function newTask(title: string, createdAt = Date.now()): TaskInput {
  return {
    id: crypto.randomUUID(),
    title,
    done: false,
    createdAt,
    titleAt: createdAt,
    doneAt: createdAt,
  };
}
