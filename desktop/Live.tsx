import { Notifications } from "nsh";
import { GlobalShortcut } from "nsh/desktop";
import { createLiveTransport } from "./src/live";
import { start } from "./src/shell";

start(createLiveTransport(), false, { notifications: Notifications, shortcuts: GlobalShortcut });
