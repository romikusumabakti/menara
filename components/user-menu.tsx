import {
  ChevronsUpDown,
  FaceSlightlySmiling,
  IdCard,
  Info,
  Languages,
  LogOut,
  Monitor,
  Moon,
  Shapes,
  Sun,
  UserRound,
} from "lucide-react";
import * as React from "react";
import { useTransition } from "react";
import { useLocale, useTranslations } from "use-intl";
import { AboutDialog } from "@/components/about-dialog";
import { AccentDot } from "@/components/accent-dot";
import { useAccent } from "@/components/accent-provider";
import { MotifInfoDialog } from "@/components/motif-info";
import { useMotif } from "@/components/motif-provider";
import { type Theme, useTheme } from "@/components/theme-provider";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuPortal,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { SidebarMenuButton } from "@/components/ui/sidebar";
import { TooltipHint } from "@/components/ui/tooltip";
import { StatusDialog } from "@/components/user/status-dialog";
import { UserAvatar } from "@/components/user/user-avatar";
import { persistLocale } from "@/i18n/locale-preference";
import { type Locale, localeLabels, locales } from "@/i18n/locales";
import { usePathname, useRouter } from "@/i18n/navigation";
import { ACCENT_GROUPS, type AccentColor } from "@/lib/accents";
import { getMotif, MOTIFS, type MotifPreference } from "@/lib/motifs";
import { resetSession } from "@/web/api/session";
import { signOut } from "@/web/sign-out";

export type UserSummary = {
  id: string;
  name: string;
  email: string;
  image: string | null;
  status: {
    emoji: string | null;
    text: string | null;
    expiresAt: string | null;
  } | null;
  timeZone: string;
};

const themeOptions = [
  { value: "light", icon: Sun },
  { value: "dark", icon: Moon },
  { value: "system", icon: Monitor },
] as const;

export function UserMenu({
  user,
  variant = "avatar",
}: {
  user: UserSummary;
  variant?: "avatar" | "sidebar";
}) {
  const t = useTranslations("userMenu");
  const tTheme = useTranslations("themeSwitcher");
  const tAccent = useTranslations("accentSwitcher");
  const { accent, setAccent } = useAccent();
  const tMotif = useTranslations("motifs");
  const { preference, motif, today, setPreference } = useMotif();
  const [aboutMotif, setAboutMotif] = React.useState(false);
  const router = useRouter();
  const pathname = usePathname();
  const currentLocale = useLocale() as Locale;
  const { theme, setTheme } = useTheme();
  const [pending, startTransition] = useTransition();
  const [statusOpen, setStatusOpen] = React.useState(false);
  const [aboutOpen, setAboutOpen] = React.useState(false);
  const tAbout = useTranslations("about");

  function motifLabel(p: MotifPreference): string {
    if (p === "daily") return tMotif("daily");
    if (p === "none") return tMotif("none");
    return getMotif(p).name;
  }

  async function onSignOut() {
    await signOut();
    // Forget the old session's data before the gate sees the next page.
    await resetSession();
    router.push("/sign-in");
  }

  function onLocaleChange(value: string) {
    const locale = value as Locale;
    if (locale === currentLocale) return;
    startTransition(() => {
      // Server-rendered text in the cached reads is in the old locale:
      // refetch once the URL (and so `X-Locale`) has switched.
      persistLocale(locale);
      void router.replace(pathname, { locale }).then(() => router.refresh());
    });
  }

  return (
    <>
      <DropdownMenu>
        {variant === "sidebar" ? (
          <DropdownMenuTrigger
            render={<SidebarUserTrigger user={user} label={t("ariaLabel")} />}
          />
        ) : (
          <TooltipHint label={t("ariaLabel")}>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon"
                  className="rounded-full"
                  aria-label={t("ariaLabel")}
                >
                  <UserAvatar user={user} size="md" />
                </Button>
              }
            />
          </TooltipHint>
        )}
        <DropdownMenuContent
          align="end"
          side={variant === "sidebar" ? "right" : "bottom"}
          sideOffset={variant === "sidebar" ? 8 : undefined}
          className="w-64"
        >
          <DropdownMenuLabel className="font-normal">
            <div className="flex flex-col gap-0.5 min-w-0">
              <span className="text-sm font-medium text-foreground truncate">
                {user.name}
              </span>
              <span className="text-xs truncate">{user.email}</span>
            </div>
          </DropdownMenuLabel>
          {/* The status doubles as its own edit control, GitHub-style. */}
          <DropdownMenuItem onClick={() => setStatusOpen(true)}>
            {user.status ? (
              <>
                <span className="sr-only">{t("editStatus")}: </span>
                {user.status.emoji ? (
                  <span className="w-4 text-center leading-none">
                    {user.status.emoji}
                  </span>
                ) : (
                  <FaceSlightlySmiling />
                )}
                <span className="truncate">{user.status.text}</span>
              </>
            ) : (
              <>
                <FaceSlightlySmiling />
                <span className="text-muted-foreground">{t("setStatus")}</span>
              </>
            )}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => router.push(`/people/${user.id}`)}>
            <IdCard />
            {t("myProfile")}
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => router.push("/account")}>
            <UserRound />
            {t("account")}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              {theme === "dark" ? (
                <Moon />
              ) : theme === "light" ? (
                <Sun />
              ) : (
                <Monitor />
              )}
              {t("theme")}
              <CurrentValue>{tTheme(theme)}</CurrentValue>
            </DropdownMenuSubTrigger>
            <DropdownMenuPortal>
              <DropdownMenuSubContent>
                <DropdownMenuRadioGroup
                  value={theme}
                  onValueChange={(v) => setTheme(v as Theme)}
                >
                  {themeOptions.map(({ value, icon: Icon }) => (
                    <DropdownMenuRadioItem key={value} value={value}>
                      <Icon className="size-4" />
                      {tTheme(value)}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuPortal>
          </DropdownMenuSub>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <AccentDot accent={accent} className="mx-0.5" />
              {t("accent")}
              <CurrentValue>{tAccent(accent)}</CurrentValue>
            </DropdownMenuSubTrigger>
            <DropdownMenuPortal>
              <DropdownMenuSubContent>
                <DropdownMenuRadioGroup
                  value={accent}
                  onValueChange={(v) => setAccent(v as AccentColor)}
                >
                  {ACCENT_GROUPS.map((group, i) => (
                    <React.Fragment key={group[0]}>
                      {i > 0 && <DropdownMenuSeparator />}
                      {group.map((a) => (
                        <DropdownMenuRadioItem key={a} value={a}>
                          <AccentDot accent={a} />
                          {tAccent(a)}
                        </DropdownMenuRadioItem>
                      ))}
                    </React.Fragment>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuPortal>
          </DropdownMenuSub>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <Shapes />
              {tMotif("label")}
              <CurrentValue>{motifLabel(preference)}</CurrentValue>
            </DropdownMenuSubTrigger>
            <DropdownMenuPortal>
              <DropdownMenuSubContent className="max-h-[min(70vh,34rem)] overflow-y-auto">
                {motif ? (
                  <>
                    <DropdownMenuItem onClick={() => setAboutMotif(true)}>
                      <Info />
                      {tMotif("about", { name: getMotif(motif).name })}
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                  </>
                ) : null}
                <DropdownMenuRadioGroup
                  value={preference}
                  onValueChange={(v) => setPreference(v as MotifPreference)}
                >
                  <DropdownMenuRadioItem value="daily">
                    <MotifOption
                      label={tMotif("daily")}
                      hint={getMotif(today).name}
                    />
                  </DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="none">
                    {tMotif("none")}
                  </DropdownMenuRadioItem>
                  <DropdownMenuSeparator />
                  {MOTIFS.map((m) => (
                    <DropdownMenuRadioItem key={m.slug} value={m.slug}>
                      <MotifOption
                        label={m.name}
                        hint={tMotif(`items.${m.slug}.region`)}
                      />
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuPortal>
          </DropdownMenuSub>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger disabled={pending}>
              <Languages />
              {t("language")}
              <CurrentValue>{localeLabels[currentLocale]}</CurrentValue>
            </DropdownMenuSubTrigger>
            <DropdownMenuPortal>
              <DropdownMenuSubContent>
                <DropdownMenuRadioGroup
                  value={currentLocale}
                  onValueChange={onLocaleChange}
                >
                  {locales.map((locale) => (
                    <DropdownMenuRadioItem key={locale} value={locale}>
                      {localeLabels[locale]}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuPortal>
          </DropdownMenuSub>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => setAboutOpen(true)}>
            <Info />
            {tAbout("menuItem")}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={onSignOut}>
            <LogOut />
            {t("signOut")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <StatusDialog
        key={`${user.status?.emoji}|${user.status?.text}|${user.status?.expiresAt}`}
        open={statusOpen}
        onOpenChange={setStatusOpen}
        current={user.status}
        timeZone={user.timeZone}
      />
      <AboutDialog open={aboutOpen} onOpenChange={setAboutOpen} />
      {motif ? (
        <MotifInfoDialog
          slug={motif}
          open={aboutMotif}
          onOpenChange={setAboutMotif}
        />
      ) : null}
    </>
  );
}

// The active choice, shown before a preference submenu's chevron. It takes
// all the free space (rather than `ms-auto`) so the chevron's own auto margin
// gets none, keeping every value flush against its chevron.
function CurrentValue({ children }: { children: React.ReactNode }) {
  return (
    <span className="flex-1 truncate text-end text-xs text-muted-foreground">
      {children}
    </span>
  );
}

/** A two-line radio label: the option and a muted hint under it. */
function MotifOption({ label, hint }: { label: string; hint: string }) {
  return (
    <span className="flex min-w-0 flex-col">
      <span className="truncate">{label}</span>
      <span className="truncate text-xs text-muted-foreground">{hint}</span>
    </span>
  );
}

const SidebarUserTrigger = React.forwardRef<
  HTMLButtonElement,
  {
    user: UserSummary;
    label: string;
  } & React.ButtonHTMLAttributes<HTMLButtonElement>
>(function SidebarUserTrigger({ user, label, ...props }, ref) {
  return (
    <SidebarMenuButton
      ref={ref}
      size="lg"
      aria-label={label}
      className="data-popup-open:bg-sidebar-accent data-popup-open:text-sidebar-accent-foreground"
      {...props}
    >
      <UserAvatar user={user} size="md" />
      <div className="grid flex-1 text-left text-sm leading-tight min-w-0">
        <span className="truncate font-medium">{user.name}</span>
        <span className="truncate text-xs text-muted-foreground">
          {user.email}
        </span>
      </div>
      <ChevronsUpDown className="ml-auto size-4 opacity-60 shrink-0" />
    </SidebarMenuButton>
  );
});
