/** A setting turned on or off: its label and what it does, then the switch (a native checkbox). */
export function Switch({
  label,
  hint,
  checked,
  onChange,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <label className="flex cursor-pointer items-center gap-4">
      <span className="flex flex-1 flex-col">
        <span className="font-medium">{label}</span>
        {hint && <span className="text-fg-muted text-sm">{hint}</span>}
      </span>
      <input
        type="checkbox"
        role="switch"
        aria-checked={checked}
        className="bg-switch-track after:bg-canvas checked:bg-switch-track-checked relative m-0 h-5 w-9 flex-none cursor-pointer appearance-none rounded-full transition-[background] after:absolute after:top-0.5 after:left-0.5 after:size-4 after:rounded-full after:shadow-sm after:transition-transform after:content-[''] checked:after:translate-x-4"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
      />
    </label>
  );
}
