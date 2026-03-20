import { createApp } from "./app";
import { getEnv } from "./config/env";

const env = getEnv();
const { app } = createApp(env);

app.listen(env.PORT, () => {
  // eslint-disable-next-line no-console
  console.log(`API listening on port ${env.PORT}`);
});
