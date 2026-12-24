// Loads the mascot (figma-plugin-src/moki-*.js, two slices of one function) into Node.
const fs = require("fs");
const path = require("path");
module.exports = () => new Function(["moki-rig.js", "moki-draw.js"]
  .map(f => fs.readFileSync(path.join(__dirname, "..", "..", "figma-plugin-src", f), "utf8")).join("") + "\nreturn Moki;")();
