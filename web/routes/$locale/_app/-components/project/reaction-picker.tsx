import { useLocale } from "use-intl";
import {
  EmojiPicker,
  EmojiPickerContent,
  EmojiPickerFooter,
  EmojiPickerSearch,
} from "@/components/ui/emoji-picker";
import { EMOJIBASE_BASE_PATH, emojibaseLocale } from "@/lib/emojibase";

// The emoji picker of the add-reaction popover. Its own module so the issue
// page loads frimousse only when someone opens the picker; the emoji data
// itself comes from Menara's own /assets (lib/emojibase.ts).
export default function ReactionPicker({
  onSelect,
}: {
  onSelect: (emoji: string) => void;
}) {
  const locale = useLocale();
  return (
    <EmojiPicker
      className="h-80"
      locale={emojibaseLocale(locale)}
      emojibaseUrl={EMOJIBASE_BASE_PATH}
      // comment-reactions.tsx sizes the loading placeholder from this.
      columns={8}
      onEmojiSelect={({ emoji }) => onSelect(emoji)}
    >
      {/* Focused on open, so typing searches and Enter picks at once. */}
      <EmojiPickerSearch autoFocus />
      <EmojiPickerContent />
      <EmojiPickerFooter />
    </EmojiPicker>
  );
}
