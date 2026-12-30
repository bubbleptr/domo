import { createLiveTransport } from "./src/live";
import { start } from "./src/shell";

start(createLiveTransport(), false);
