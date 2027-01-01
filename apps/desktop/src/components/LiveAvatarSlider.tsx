import * as Slider from "@radix-ui/react-slider";

/** Use the same keyboard, capture and ARIA semantics throughout the studio.
 * Range and thumb are computed from the same value by the primitive. */
export function LiveAvatarSlider({
  label,
  value,
  min,
  max,
  step = 0.05,
  defaultValue,
  formatValue,
  onChange,
  testId,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  defaultValue: number;
  formatValue?: (v: number) => string;
  onChange: (next: number) => void;
  testId?: string;
}) {
  const shown = formatValue ? formatValue(value) : value.toFixed(2);
  const reset = () => onChange(defaultValue);
  return (
    <div className="la-slider-row" data-testid={testId}>
      <div className="la-slider-head">
        <span className="la-slider-label">{label}</span>
        <span className="la-slider-val">{shown}</span>
      </div>
      <Slider.Root className="la-slider-track" min={min} max={max} step={step}
        value={[value]} onValueChange={([v]) => { if (v != null) onChange(v); }}
        title="拖动调节，双击恢复默认" onDoubleClick={reset}
        onKeyDown={event => {
          if (event.key === "0" || event.key === "Backspace") {
            event.preventDefault();
            reset();
          }
        }}>
        <Slider.Track className="la-slider-rail">
          <Slider.Range className="la-slider-fill" />
        </Slider.Track>
        <Slider.Thumb className="la-slider-thumb" aria-label={label} aria-valuetext={shown} />
      </Slider.Root>
    </div>
  );
}
