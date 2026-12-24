function compactSpaces(text) {
	return String(text ?? "").trim().replace(/\s+/g, " ");
}

// Commands, prompts and messages: line breaks and spacing are part of them.
function trimText(text) {
	return String(text ?? "").trim();
}

module.exports = { compactSpaces, trimText };
