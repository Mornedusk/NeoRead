import antigravity from "@lobehub/icons-static-svg/icons/antigravity-color.svg";
import claude from "@lobehub/icons-static-svg/icons/claude-color.svg";
import deepseek from "@lobehub/icons-static-svg/icons/deepseek-color.svg";
import openai from "@lobehub/icons-static-svg/icons/openai.svg";
import { tone } from "./tone";
import { Terminal } from "lucide-react";

const brands = new Map([
  ["agy", antigravity],
  ["claude", claude],
  ["codex", openai],
  ["dsh", deepseek],
]);

export function HarnessIcon({
  kind,
  className = "size-4 shrink-0",
  framed = false,
}: {
  kind: string;
  className?: string;
  framed?: boolean;
}) {
  const icon = brands.get(kind);
  const logo = !icon ? (
    <Terminal aria-hidden className={className} />
  ) : icon === openai ? (
    <span
      aria-hidden
      {...tone("library")}
      className={"tone-ink " + className}
      style={{
        backgroundColor: "currentColor",
        mask: 'url("' + icon + '") center / contain no-repeat',
      }}
    />
  ) : (
    <img className={className} src={icon} alt="" />
  );
  return framed ? (
    <span
      {...tone(icon === openai ? "library" : undefined)}
      className="tone-soft grid size-8 shrink-0 place-items-center rounded-lg border bg-background"
    >
      {logo}
    </span>
  ) : (
    logo
  );
}
