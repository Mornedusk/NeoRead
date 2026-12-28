import { LoaderCircle, type LucideProps } from "lucide-react";
import { cn } from "@neoread/ui/lib/utils";

export function Spinner({ className, ...props }: LucideProps) {
  return (
    <LoaderCircle
      className={cn("motion-safe:animate-spin", className)}
      {...props}
    />
  );
}
