import { FastForward, Rewind } from "lucide-react";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import { ButtonGroup } from "@/components/ui/button-group";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { AdvanceDirection, AdvanceUnit } from "./duration";

/**
 * The clock card's Step row: shift the clock backward or forward by an amount.
 * One button group, so it reads as one control; the amount and unit are
 * labelled for screen readers. Always left-to-right: Backward sits left of
 * Forward in RTL locales too, matching its icons.
 */
export function AdvanceFields({
  idPrefix,
  amount,
  unit,
  disabled,
  submitting,
  onAmountChange,
  onUnitChange,
  onSubmit,
}: {
  idPrefix: string;
  amount: string;
  unit: AdvanceUnit;
  disabled: boolean;
  /** The direction whose request is in flight, if any. */
  submitting: AdvanceDirection | null;
  onAmountChange: (value: string) => void;
  onUnitChange: (value: AdvanceUnit) => void;
  onSubmit: (direction: AdvanceDirection) => void;
}) {
  const t = useTranslations("mockTime");

  return (
    <fieldset dir="ltr" aria-label={t("advance.title")}>
      <ButtonGroup>
        <Button
          variant="outline"
          onClick={() => onSubmit("backward")}
          disabled={disabled}
        >
          <Rewind data-icon="inline-start" />
          {submitting === "backward"
            ? t("advance.submitting")
            : t("advance.backward")}
        </Button>
        <Input
          id={`${idPrefix}-advance-amount`}
          aria-label={t("advance.amountLabel")}
          type="number"
          min={1}
          step={1}
          value={amount}
          onChange={(e) => onAmountChange(e.target.value)}
          disabled={disabled}
          className="w-20 flex-none tabular-nums"
        />
        <Select
          value={unit}
          onValueChange={(v) => onUnitChange(v as AdvanceUnit)}
          disabled={disabled}
        >
          <SelectTrigger
            id={`${idPrefix}-advance-unit`}
            aria-label={t("advance.unitLabel")}
            className="w-28"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="minutes">
              {t("advance.units.minutes")}
            </SelectItem>
            <SelectItem value="hours">{t("advance.units.hours")}</SelectItem>
            <SelectItem value="days">{t("advance.units.days")}</SelectItem>
          </SelectContent>
        </Select>
        <Button
          variant="outline"
          onClick={() => onSubmit("forward")}
          disabled={disabled}
        >
          {submitting === "forward"
            ? t("advance.submitting")
            : t("advance.forward")}
          <FastForward data-icon="inline-end" />
        </Button>
      </ButtonGroup>
    </fieldset>
  );
}
