// Registry arguments are literal and the working directory belongs to the client.
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const entry = join(__dirname, "dist", "src", "cli.js");
process.argv.splice(1, 0, entry);
import(pathToFileURL(entry).href).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
