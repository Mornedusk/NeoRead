import antigravity from "@lobehub/icons-static-svg/icons/antigravity-color.svg";
import claude from "@lobehub/icons-static-svg/icons/claude-color.svg";
import deepseek from "@lobehub/icons-static-svg/icons/deepseek-color.svg";
import openai from "@lobehub/icons-static-svg/icons/openai.svg";
import { Terminal } from "lucide-react";

const brands = new Map([
  ["agy", antigravity],
  ["claude", claude],
  ["codex", openai],
  ["dsh", deepseek],
]);

export function HarnessIcon({
  id,
  className = "size-4 shrink-0",
}: {
  id: string;
  className?: string;
}) {
  const icon = brands.get(id);
  if (!icon) return <Terminal aria-hidden className={className} />;
  if (icon === openai)
    return (
      <span
        aria-hidden
        className={className}
        style={{
          backgroundColor: "currentColor",
          mask: 'url("' + icon + '") center / contain no-repeat',
        }}
      />
    );
  return <img className={className} src={icon} alt="" />;
}
