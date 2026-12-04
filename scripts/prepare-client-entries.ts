import { run, safeMessage } from '../src/psychologists/course-migration-cli';
run(process.argv.slice(2))
  .then((r) => console.log(JSON.stringify(r)))
  .catch((e) => {
    console.error(safeMessage(e));
    process.exitCode = 1;
  });
