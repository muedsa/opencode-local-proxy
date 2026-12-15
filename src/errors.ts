import type { ApiFamily } from "./router.ts";

export interface HttpErrorOptions {
	code?: string | null;
	type?: string;
	headers?: Record<string, string>;
}

export class HttpError extends Error {
	status: number;
	code: string | null | undefined;
	type: string | undefined;
	headers: Record<string, string> | undefined;

	constructor(status: number, message: string, options: HttpErrorOptions = {}) {
		super(message);
		this.name = "HttpError";
		this.status = status;
		this.code = options.code;
		this.type = options.type;
		this.headers = options.headers;
	}
}

function openAIError(status: number): string {
	if (status === 429) return "rate_limit_error";
	if (status >= 500) return "api_error";
	return "invalid_request_error";
}

function openAICode(status: number, code?: string | null): string | null {
	if (code) return code;
	switch (status) {
		case 401:
			return "invalid_api_key";
		case 403:
			return "insufficient_permissions";
		case 404:
			return "unknown_path";
		case 405:
			return "method_not_allowed";
		case 413:
			return "request_too_large";
		case 429:
			return "rate_limit_exceeded";
		case 502:
		case 503:
		case 504:
			return "upstream_error";
		default:
			return null;
	}
}

function anthropicType(status: number): string {
	if (status === 400) return "invalid_request_error";
	if (status === 401) return "authentication_error";
	if (status === 403) return "permission_error";
	if (status === 404) return "not_found_error";
	if (status === 413) return "request_too_large";
	if (status === 429) return "rate_limit_error";
	if (status === 529) return "overloaded_error";
	return status >= 500 ? "api_error" : "invalid_request_error";
}

function geminiStatus(status: number): string {
	switch (status) {
		case 400:
			return "INVALID_ARGUMENT";
		case 401:
			return "UNAUTHENTICATED";
		case 403:
			return "PERMISSION_DENIED";
		case 404:
			return "NOT_FOUND";
		case 405:
			return "FAILED_PRECONDITION";
		case 413:
			return "OUT_OF_RANGE";
		case 429:
			return "RESOURCE_EXHAUSTED";
		case 500:
			return "INTERNAL";
		case 502:
		case 503:
			return "UNAVAILABLE";
		case 504:
			return "DEADLINE_EXCEEDED";
		default:
			return status >= 500 ? "INTERNAL" : "INVALID_ARGUMENT";
	}
}

/** 按客户端使用的 API 家族返回对应的错误结构，避免工具解析不了错误。 */
export function errorBody(
	family: ApiFamily,
	status: number,
	message: string,
	{ code, type }: { code?: string | null; type?: string } = {},
): Record<string, unknown> {
	if (family === "anthropic") {
		return {
			type: "error",
			error: { type: type ?? anthropicType(status), message },
		};
	}
	if (family === "gemini") {
		return {
			error: {
				code: status,
				message,
				status: type ?? geminiStatus(status),
			},
		};
	}
	return {
		error: {
			message,
			type: type ?? openAIError(status),
			param: null,
			code: openAICode(status, code),
		},
	};
}
