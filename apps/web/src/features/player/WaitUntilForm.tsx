import { useId, useState, type FormEvent } from "react";
import { worldClock, type NativeWorldActionPreflight } from "@story-to-cyoa/runtime";

const dayMinutes = 1440;

export function WaitUntilForm({ current, presets, blocked, error, preview, confirm, cancel }: {
  current: number;
  presets: number[];
  blocked: boolean;
  error: string | null;
  preview: (target: number) => NativeWorldActionPreflight;
  confirm: (target: number, fingerprint: string) => void;
  cancel: () => void;
}) {
  const dayId = useId();
  const timeId = useId();
  const [time, setTime] = useState("");
  const [dayOffset, setDayOffset] = useState(0);
  const dayStart = current - current % dayMinutes;
  const clock = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  const target = clock ? dayStart + dayOffset * dayMinutes + Number(clock[1]) * 60 + Number(clock[2]) : null;
  const check = target === null ? null : preview(target);

  const selectTarget = (minute: number) => {
    setDayOffset(Math.floor((minute - dayStart) / dayMinutes));
    const withinDay = minute % dayMinutes;
    setTime(`${String(Math.floor(withinDay / 60)).padStart(2, "0")}:${String(withinDay % 60).padStart(2, "0")}`);
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!blocked && target !== null && check?.ready) confirm(target, check.fingerprint);
  };

  return <form className="player-wait-until" onSubmit={submit}>
    <h2 id="world-wait-until-title">Wait until</h2>
    <div className="player-wait-shortcuts"><label htmlFor={dayId}>Day</label>
    <select id={dayId} value={dayOffset} onChange={event => setDayOffset(Number(event.target.value))}>
      <option value={0}>Today</option>
      <option value={1}>Tomorrow</option>
    </select></div>
    <div className="player-wait-shortcuts"><label htmlFor={timeId}>Target game time</label>
    <input id={timeId} type="time" value={time} step={60} onChange={event => setTime(event.target.value)} /></div>
    <div className="player-wait-shortcuts" role="group" aria-label="Wait shortcuts">
      {presets.map(minutes => <button key={minutes} type="button" onClick={() => selectTarget(current + minutes)}>+{minutes} min</button>)}
      <button type="button" onClick={() => selectTarget(dayStart + dayMinutes)}>Next midnight</button>
    </div>
    <p>Now: {worldClock(current)}</p>
    {target !== null && <p role="status">
      {worldClock(target)}{check?.ready ? ` · ${target - current} min requested` : ` · ${check?.message}`}
    </p>}
    <p>A required encounter can interrupt this wait.</p>
    {error && <p role="alert">{error}</p>}
    <div className="player-wait-shortcuts">
      <button type="button" autoFocus onClick={cancel}>Cancel</button>
      <button type="submit" disabled={blocked || !check?.ready}>Confirm wait</button>
    </div>
  </form>;
}
