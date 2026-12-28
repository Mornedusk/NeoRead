// The processor's single-level PDF layout notation. Only the remark pass
// renders these matches, after Markdown has isolated math, links and code.
export const layoutScript = /([_^])\{([^{}\r\n]{1,128})\}/g;

export const scriptText = (value: string) => value.replace(layoutScript, "$2");
