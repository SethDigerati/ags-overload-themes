import app from "ags/gtk4/app"
import style from "./style.css"
import { colors } from "./config"
import { RightCol, LeftCol } from "./src/ColumnWindows"

const css = `@define-color accent ${colors.yellow};
@define-color hr ${colors.hr};
${style}`

app.start({
  css,
  main() {
    RightCol()
    LeftCol()
  },
})
