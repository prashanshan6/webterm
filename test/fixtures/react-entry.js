// Bundled by the fixture server into /vendor/react.js, so that the React test
// page can use React from a plain script tag.
import * as React from "react";
import { createRoot } from "react-dom/client";

globalThis.React = React;
globalThis.ReactDOM = { createRoot };
