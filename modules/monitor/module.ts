import { defineModule } from "@aihot/contracts/modules";

export default defineModule({
  name: "monitor",
  pages: [{ path: "monitor", file: "route.tsx", id: "monitor" }],
  apiPaths: [/^\/api\/monitor(?:\/|$)/],
});