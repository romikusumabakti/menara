import { Check, ChevronDown, Plus, Star } from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import { EnvironmentHost, urlHost } from "@/components/nav/environment-host";
import { EnvironmentKindBadge } from "@/components/nav/environment-kind-badge";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@/components/ui/command";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  useFavoriteEnvironments,
  useSetEnvironmentFavorite,
} from "@/hooks/use-environment-favorites";
import { useRouter } from "@/i18n/navigation";
import { cn } from "@/lib/utils";
import type { EnvironmentListItem } from "@/web/api/environments";

export function EnvironmentSwitcher({
  environments,
  activeEnvironment,
  createHref,
  onSelect,
}: {
  // The active project's environments, already in display order.
  environments: readonly EnvironmentListItem[];
  // Null on project-level pages: the trigger shows a placeholder.
  activeEnvironment: EnvironmentListItem | null;
  createHref: string | null;
  onSelect: (env: EnvironmentListItem) => void;
}) {
  const t = useTranslations("header");
  const tEnv = useTranslations("environments");
  const favorites = useFavoriteEnvironments();
  const { mutate: setFavorite } = useSetEnvironmentFavorite();
  const activeIsFavorite =
    activeEnvironment !== null &&
    favorites.some((f) => f.environmentId === activeEnvironment.id);
  const router = useRouter();
  const [open, setOpen] = React.useState(false);

  function select(env: EnvironmentListItem) {
    setOpen(false);
    if (env.id !== activeEnvironment?.id) onSelect(env);
  }

  const activeLabel = activeEnvironment ? activeEnvironment.name : null;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            role="combobox"
            aria-expanded={open}
            aria-label={
              activeLabel
                ? t("switchEnvironment", { name: activeLabel })
                : t("selectEnvironment")
            }
            // `shrink` overrides Button's shrink-0 so a long name truncates
            // instead of overflowing the breadcrumb into the header controls.
            className="gap-1.5 h-8 px-2 font-medium min-w-0 shrink"
          />
        }
      >
        {activeEnvironment ? (
          <>
            <span className="truncate max-w-[160px] sm:max-w-[300px]">
              {activeLabel}
            </span>
            <EnvironmentKindBadge kind={activeEnvironment.kind} />
          </>
        ) : (
          <span className="truncate text-muted-foreground">
            {t("selectEnvironment")}
          </span>
        )}
        <ChevronDown className="size-3.5 opacity-60 shrink-0" />
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 p-0">
        <Command>
          {environments.length > 0 && (
            <CommandInput
              placeholder={t("searchEnvironment")}
              className="h-9"
            />
          )}
          <CommandList>
            {environments.length > 0 ? (
              <>
                <CommandEmpty>{t("noEnvironment")}</CommandEmpty>
                <CommandGroup>
                  {environments.map((env) => (
                    <CommandItem
                      key={env.id}
                      value={`${env.name} ${env.slug} ${urlHost(env.url) ?? ""}`}
                      onSelect={() => select(env)}
                    >
                      <span className="flex-1 min-w-0 truncate">
                        {env.name}
                      </span>
                      <EnvironmentHost url={env.url} className="max-w-[40%]" />
                      <EnvironmentKindBadge kind={env.kind} />
                      <Check
                        className={cn(
                          "size-4 shrink-0",
                          env.id === activeEnvironment?.id
                            ? "opacity-100"
                            : "opacity-0"
                        )}
                      />
                    </CommandItem>
                  ))}
                </CommandGroup>
              </>
            ) : (
              <p className="py-6 text-center text-sm text-muted-foreground">
                {t("noEnvironmentInProject")}
              </p>
            )}
            {activeEnvironment && (
              <>
                <CommandSeparator />
                <CommandGroup>
                  <CommandItem
                    value="__toggle-favorite"
                    onSelect={() => {
                      setOpen(false);
                      setFavorite({
                        environmentId: activeEnvironment.id,
                        favorite: !activeIsFavorite,
                      });
                    }}
                  >
                    <Star
                      className={cn(
                        "size-4",
                        activeIsFavorite && "fill-current"
                      )}
                    />
                    {activeIsFavorite
                      ? tEnv("removeFavorite")
                      : tEnv("addFavorite")}
                  </CommandItem>
                </CommandGroup>
              </>
            )}
            {createHref && (
              <>
                {environments.length > 0 && <CommandSeparator />}
                <CommandGroup>
                  <CommandItem
                    value="__create-environment"
                    onSelect={() => {
                      setOpen(false);
                      router.push(createHref);
                    }}
                  >
                    <Plus className="size-4" />
                    {t("createEnvironment")}
                  </CommandItem>
                </CommandGroup>
              </>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
