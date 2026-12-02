// deno-lint-ignore-file no-explicit-any
import { clog, sleep } from "@aurellis/helpers";
import * as path from "@std/path";

async function streamLogger(reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>) {
	while (true) {
		const { value, done } = await reader.read();
		if (value) {
			const lines = new TextDecoder().decode(value).trimStart().trimEnd().replaceAll("\r", "").split("\n");
			for (const line of lines) {
				if (line.length) clog(line, "Log", "ComfyUI");
			}
		}
		if (done) break;
	}
}

/**
 * Options for a ComfyUI process started by this library.
 */
export interface ComfyOptions {
	/**
	 * Python executable to run ComfyUI with, e.g. a venv's python or the portable build's
	 * python_embeded/python.exe. (Default - "python")
	 */
	python?: string;
	/**
	 * Address for ComfyUI to listen on. Use "127.0.0.1" to keep it off the network. (Default - "0.0.0.0")
	 */
	listen?: string;
	/**
	 * Extra arguments for main.py, e.g. ["--windows-standalone-build"].
	 */
	args?: string[];
	/**
	 * Print ComfyUI's output through clog. When false, the output is discarded. (Default - true)
	 */
	logOutput?: boolean;
}

/**
 * An instance of a ComfyUI process. Or the API for an already running ComfyUI server.
 */
export class Comfy {
	/**
	 * A class that manages a ComfyUI server. The server can also be running externally on the specified port and this class will still work.
	 * This constructor will signal the server to be initialised if it isn't already, but will not wait for the initialisation to finish.
	 * @param comfyFolder The relative folder to the ComfyUI install, do not provide the path to main.py, just the folder that it is in. Leave blank to force comfy to run externally.
	 * @param PORT The port to run the server on, or that a server is currently already running on.
	 * @param quietInit Whether to silence errors while initialising.
	 * @param options How to start ComfyUI, if this instance starts it.
	 */
	constructor(
		private readonly comfyFolder?: string,
		readonly PORT = 8000,
		quietInit = false,
		private readonly options: ComfyOptions = {}
	) {
		this.init(quietInit);
	}

	/**
	 * Whether a ComfyUI process started by this instance is running.
	 * False for a server running externally, and after the process exits or is closed.
	 */
	get running(): boolean {
		return this._proc !== null;
	}

	/**
	 * Close the comfyUI server and read remaining output.
	 * A later call to any method (or serverReady) starts a new process.
	 */
	async close(): Promise<void> {
		const proc = this._proc;
		if (!proc) return;
		try {
			proc.kill();
		} catch {
			// Already exited.
		}
		await proc.status;
		await Promise.all([this.stderrReader, this.stdoutReader]);
		this._proc = null;
	}

	/**
	 * Waits until the server is running, or any other server is responding on the ComfyUI port.
	 * @param pollRate The rate in ms to poll the server.
	 * @param quiet Whether to silence error logs. (Default - false)
	 * @param timeoutMs Give up and throw after this many ms. (Default - wait forever)
	 */
	async serverReady(pollRate = 500, quiet = false, timeoutMs?: number) {
		await this.init(quiet);
		const deadline = timeoutMs === undefined ? Infinity : Date.now() + timeoutMs;
		while (true) {
			try {
				const res = await fetch(`http://localhost:${this.PORT}`, { method: "HEAD" });
				if (res.ok) return;
			} catch {
				// Not up yet.
			}
			if (Date.now() >= deadline) throw new Error(`ComfyUI wasn't ready on port ${this.PORT} within ${timeoutMs}ms`);
			await sleep(pollRate);
		}
	}

	/**
	 * Get the status of a prompt by the prompt id.
	 * @param id The id of the prompt.
	 * @returns The status of the prompt.
	 */
	async getJobHistory(id: string): Promise<ComfyHistoryResponse> {
		await this.serverReady();
		return await (await fetch(`http://localhost:${this.PORT}/history/${id}`)).json();
	}

	/**
	 * Prompt ComfyUI with a workflow.
	 * @param workflow The workflow prompt.
	 * @returns A comfy prompt response including the prompt id for managing output.
	 */
	async prompt(workflow: Workflow): Promise<ComfyPromptResponse> {
		await this.serverReady();
		return await (await fetch(`http://localhost:${this.PORT}/prompt`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt: workflow }) })).json();
	}

	/**
	 * Unloads loaded models and frees cached VRAM used by ComfyUI.
	 */
	async freeModels(): Promise<void> {
		await this.serverReady();

		const res = await fetch(`http://localhost:${this.PORT}/free`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				unload_models: true,
				free_memory: true
			})
		});

		if (!res.ok) {
			throw new Error(`Failed to free ComfyUI models: ${res.status} ${res.statusText}`);
		}
	}

	/**
	 * Managed process.
	 */
	private _proc: Deno.ChildProcess | null = null;

	/**
	 * Ensures that something is running on the specified port. Returns false if that thing isn't a managed ComfyUI process.
	 * @param quiet Whether to silence errors in init. (Default - false)
	 */
	private async init(quiet = false): Promise<boolean> {
		try {
			const res = await fetch(`http://localhost:${this.PORT}`, { method: "HEAD" });
			if (!res.ok) {
				if (!quiet) clog(`😯 Something is running on the ComfyUI port: ${this.PORT}, but it isn't ComfyUI. Please close whatever it is and try again...`, "Error");
			} else return false;
		} catch {
			if (this._proc === null && this.comfyFolder) {
				this.spawn(this.comfyFolder);
			} else if (this._proc === null) {
				if (!quiet) clog("ComfyUI is not running and you haven't specified an installation path. ComfyUI will not be launched by this process and no methods will resolve until it is launched externally.", "Warning");
			}
		}
		return true;
	}

	/**
	 * Spawn the ComfyUI process.
	 */
	private spawn(comfyFolder: string) {
		const folder = path.resolve(comfyFolder);
		const logOutput = this.options.logOutput ?? true;
		const proc = new Deno.Command(this.options.python ?? "python", {
			args: [path.join(folder, "main.py"), "--listen", this.options.listen ?? "0.0.0.0", "--port", this.PORT.toString(), ...(this.options.args ?? [])],
			cwd: folder,
			stdout: logOutput ? "piped" : "null",
			stderr: logOutput ? "piped" : "null"
		}).spawn();
		this._proc = proc;
		this.stderrReader = null;
		this.stdoutReader = null;
		if (logOutput) this.onProcReady(proc);
		// Forget the process when it exits on its own (crash, out of memory), so the next call starts a new one.
		proc.status.then(() => {
			if (this._proc === proc) this._proc = null;
		});
	}

	private stderrReader: Promise<void> | null = null;
	private stdoutReader: Promise<void> | null = null;

	/**
	 * Code to run when proc is running.
	 */
	private onProcReady(proc: Deno.ChildProcess) {
		this.stderrReader = streamLogger(proc.stderr.getReader());
		this.stdoutReader = streamLogger(proc.stdout.getReader());
	}
}

/**
 * The response shape from polling the history of a prompt id.
 */
export type ComfyHistoryResponse = Record<string, ComfyHistoryEntry>;

/**
 * The shape of a response from the history endpoint.
 */
export interface ComfyHistoryEntry {
	/**
	 * The original prompt.
	 */
	prompt: ComfyPromptTuple;
	/**
	 * Outputs from this job.
	 */
	outputs?: Record<string, ComfyNodeOutput>;
	/**
	 * The status of this job.
	 */
	status?: ComfyExecutionStatus;
}

/**
 * The prompt tuple collection in history. Includes the original configuration.
 *
 * - queue position
 * - prompt id
 * - original workflow
 * - extra metadata
 */
export type ComfyPromptTuple = [
	number, // queue index
	string, // prompt_id
	Workflow,
	Record<string, unknown> // extra metadata (often empty)
];

/**
 * A workflow to prompt the server with.
 */
export type Workflow = Record<
	string, // node id
	{
		inputs: Record<string, unknown>;
		class_type: string;
		_meta?: {
			title?: string;
		};
	}
>;

/**
 * Specifies the output of "output" nodes in the workflow.
 */
export interface ComfyNodeOutput {
	/**
	 * Any image output of this node.
	 */
	images?: ComfyImageOutput[];
	/**
	 * Any gif output of this node.
	 */
	gifs?: ComfyImageOutput[];
	/**
	 * Any audio output of this node.
	 */
	audio?: ComfyAudioOutput[];
	/**
	 * Any text output of this node.
	 */
	text?: string[];
	/**
	 * Just to allow custom outputs.
	 */
	[key: string]: unknown;
}

/**
 * An image output collection. Specifies the location of generated images.
 */
export interface ComfyImageOutput {
	/**
	 * The image basename.
	 */
	filename: string;
	/**
	 * The subfolder of the "output" folder to find this image.
	 */
	subfolder: string;
	/**
	 * This will almost always be "output".
	 */
	type: string;
}

/**
 * An audio output collection. Specifies the location of generated audio.
 */
export interface ComfyAudioOutput {
	/**
	 * The basename of the audio file.
	 */
	filename: string;
	/**
	 * The subfolder of the "output" folder to find this audio.
	 */
	subfolder: string;
	/**
	 * This will almost always be "output".
	 */
	type: string;
}

/**
 * The execution status of a job.
 */
export interface ComfyExecutionStatus {
	/**
	 * Generic status string.
	 */
	status_str: "success" | "error" | string;
	/**
	 * Job complete.
	 */
	completed: boolean;
	/**
	 * Additional messages about the job.
	 */
	messages?: string[];
}

// ComfyUI /prompt response type definitions

/**
 * Response returned after POSTing to /prompt
 * when a workflow is successfully queued.
 */
export interface ComfyPromptResponse {
	/**
	 * The id of the queued prompt.
	 */
	prompt_id: string;
	/**
	 * Bad naming by ComfyUI, but this is the queue position of the prompt.
	 */
	number: number;
	/**
	 * A collection of errors for nodes.
	 */
	node_errors?: ComfyNodeErrors;
}

/**
 * Map of node id -> error information.
 * Present if validation fails for one or more nodes.
 */
export type ComfyNodeErrors = Record<string, ComfyNodeError>;

/**
 * A ComfyUI response interface for errors relating to nodes.
 */
export interface ComfyNodeError {
	/**
	 * The errors themselves.
	 */
	errors: ComfyNodeValidationError[];
	/**
	 * A list of the inputs that rely on this node's output.
	 */
	dependent_outputs?: string[];
	/**
	 * The class type of the erroring node.
	 */
	class_type?: string;
}

/**
 * Individual validation error entry.
 */
export interface ComfyNodeValidationError {
	/**
	 * The error type.
	 */
	type: string;
	/**
	 * Human readable error context.
	 */
	message: string;
	/**
	 * Potential additional context.
	 */
	details?: any;
}
