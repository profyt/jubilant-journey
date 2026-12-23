import { useState } from 'react';
import type { Device } from './db/useDevice.js';
import type { Task } from './db/schema.js';
import type { Messages } from './i18n.js';

function TaskRow({
  task,
  device,
  t,
}: {
  task: Task;
  device: Device;
  t: Messages;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const { actions } = device;

  const saveDraft = () => {
    const title = draft?.trim();
    if (title && title !== task.title) void actions?.rename(task, title);
    setDraft(null);
  };

  return (
    <li className={task.done ? 'task is-done' : 'task'}>
      <input
        type="checkbox"
        checked={task.done}
        aria-label={t.doneAria(task.title)}
        onChange={() => void actions?.toggle(task)}
      />
      <input
        // Restarts the highlight when the text arrives from elsewhere.
        key={task.title}
        type="text"
        className="task__title"
        value={draft ?? task.title}
        aria-label={t.titleAria}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={saveDraft}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
        }}
      />
      {device.unsent.has(task.id) && <span className="task__unsent">{t.unsent}</span>}
      <button
        type="button"
        className="task__remove"
        aria-label={t.removeAria(task.title)}
        onClick={() => void actions?.remove(task)}
      >
        ×
      </button>
    </li>
  );
}

export function DevicePanel({ device, t }: { device: Device; t: Messages }) {
  const [title, setTitle] = useState('');
  const { name, online, actions, tasks, unsent } = device;
  const label = t.devices[name];
  const waiting = unsent.size;

  return (
    <section className={`device device--${name} ${online ? '' : 'is-offline'}`} aria-label={label}>
      <header className="device__head">
        <h2>{label}</h2>
        <label className="switch">
          <input
            type="checkbox"
            role="switch"
            checked={online}
            disabled={!actions}
            onChange={() => void actions?.setOnline(!online)}
          />
          <span className="switch__track" aria-hidden="true" />
          {t.network}
        </label>
      </header>
      <p className="device__status" role="status">
        {!online
          ? waiting > 0
            ? t.offlineWaiting(waiting)
            : t.offline
          : waiting > 0
            ? t.sending(waiting)
            : t.synced}
      </p>
      <ul className="tasks">
        {tasks.map((task) => (
          <TaskRow key={task.id} task={task} device={device} t={t} />
        ))}
      </ul>
      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          if (!title.trim()) return;
          void actions?.add(title.trim());
          setTitle('');
        }}
      >
        <input
          type="text"
          placeholder={t.newTask}
          aria-label={t.newTask}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
        <button type="submit" className="btn btn--ghost" disabled={!actions || !title.trim()}>
          {t.add}
        </button>
      </form>
    </section>
  );
}
