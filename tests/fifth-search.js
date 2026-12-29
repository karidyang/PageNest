// 对原检索驱动只增加进程取证，保留原有每轮全部断言。
const { _electron } = require("playwright-core"),
  { randomUUID } = require("node:crypto");
const launch = _electron.launch.bind(_electron);
_electron.launch = async (options) => {
  options.env.CFFIXED_USER_HOME = options.env.HOME;
  const run_id = process.env.RUN_ID,
    launch_id = randomUUID(),
    app = await launch(options),
    child = app.process();
  console.log(
    JSON.stringify({
      run_id,
      launch_id,
      pid: child.pid,
      home: await app.evaluate(({ app }) => app.getPath("home")),
    }),
  );
  child.once("exit", (exit, signal) =>
    console.log(JSON.stringify({ run_id, launch_id, exit, signal })),
  );
  return app;
};
require("./content-ui");
