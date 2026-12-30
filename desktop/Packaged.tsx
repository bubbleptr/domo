import { Notifications } from "nsh";
import { GlobalShortcut } from "nsh/desktop";
import { createLiveTransport } from "./src/live";
import { start } from "./src/shell";

// This entry resolves the signed, bundled helper without consulting PATH.
start(createLiveTransport(undefined, true), false, { notifications: Notifications, shortcuts: GlobalShortcut });
