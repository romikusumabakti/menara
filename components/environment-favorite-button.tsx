import { Star } from "lucide-react";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import { TooltipHint } from "@/components/ui/tooltip";
import { useSetEnvironmentFavorite } from "@/hooks/use-environment-favorites";
import { cn } from "@/lib/utils";

/**
 * The star that adds an environment to the caller's favorites (or removes it).
 * Quiet until the row is hovered or focused, and always visible once starred.
 */
export function EnvironmentFavoriteButton({
  environmentId,
  favorite,
  className,
}: {
  environmentId: string;
  favorite: boolean;
  className?: string;
}) {
  const t = useTranslations("environments");
  const { mutate } = useSetEnvironmentFavorite();
  const label = favorite ? t("removeFavorite") : t("addFavorite");
  return (
    <TooltipHint label={label}>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label={label}
        aria-pressed={favorite}
        onClick={() => mutate({ environmentId, favorite: !favorite })}
        className={cn(
          "relative z-10 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 aria-pressed:opacity-100 pointer-coarse:opacity-100",
          className
        )}
      >
        <Star className={cn(favorite && "fill-current text-foreground")} />
      </Button>
    </TooltipHint>
  );
}
