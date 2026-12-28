import { expectTypeOf, test } from "vitest";
import type { Processing } from "@neoread/core/processing";
import type { components } from "./schema";

test("processing responses always carry both policy and completeness flags", () => {
  type Response = components["schemas"]["Processing"];
  expectTypeOf<Processing>().toEqualTypeOf<Response>();
  expectTypeOf<Pick<Response, "enabled" | "incomplete">>().toEqualTypeOf<{
    enabled: boolean;
    incomplete: boolean;
  }>();
});
