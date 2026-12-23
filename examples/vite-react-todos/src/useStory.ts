import { useEffect, useRef, useState } from 'react';
import type { Device } from './db/useDevice.js';
import type { Messages } from './i18n.js';

const STEP_MS = 2400;

/** Plays the main scenario: both devices edit one task while one is offline. */
export function useStory(phone: Device, laptop: Device, t: Messages) {
  const [step, setStep] = useState<number | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const playing = step !== null && step < t.story.length - 1;
  const ready = Boolean(phone.actions && laptop.actions);

  async function play() {
    const { actions: onPhone } = phone;
    const { actions: onLaptop } = laptop;
    if (!onPhone || !onLaptop || playing) return;
    const pause = () => new Promise((resolve) => setTimeout(resolve, STEP_MS));

    setStep(0);
    // A task both devices already have.
    const shared = laptop.tasks.find(
      (task) =>
        !task.done &&
        !laptop.unsent.has(task.id) &&
        phone.tasks.some((other) => other.id === task.id && !other.done),
    );
    await onLaptop.setOnline(true);
    await onPhone.setOnline(true);
    const id = shared?.id ?? (await onLaptop.add(t.storyTask)).id;
    await pause();

    const steps = [
      async () => {
        await onPhone.setOnline(false);
        const task = await onPhone.get(id);
        if (task) await onPhone.rename(task, t.storyRename(task.title));
      },
      async () => {
        const task = await onLaptop.get(id);
        if (task) await onLaptop.toggle(task);
      },
      () => onPhone.setOnline(true),
    ];
    for (const [i, run] of steps.entries()) {
      if (!mounted.current) return;
      setStep(i + 1);
      await run();
      await pause();
    }
    if (mounted.current) setStep(t.story.length - 1);
  }

  return { step, playing, ready, play };
}
