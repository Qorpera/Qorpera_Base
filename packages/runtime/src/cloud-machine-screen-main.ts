import { runMachineScreenCli, runMachineScreenDaemon } from "./cloud-machine-screen.ts";

const argv = process.argv.slice(2);
const run =
	argv.length === 1 && argv[0] === "daemon"
		? runMachineScreenDaemon(process.stdin, process.stdout)
		: runMachineScreenCli({ argv, stdin: process.stdin, stdout: process.stdout });
run.then(
	(code) => {
		process.exitCode = code;
	},
	() => {
		process.stderr.write("MACHINE_SCREEN_FAILED\n");
		process.exitCode = 1;
	},
);
