// Static leak lint for DitCopy's JavaScript, in the spirit of Proxymity's leak_lint.py. DitCopy's server runs for days, so a
// process, timer, file or collection that is never cleaned up becomes a slow leak. Each finding is a rule id and a short reason.
// Silence a finding only after checking it, with a reason on that line:   // leak-ok: <why it is bounded or managed elsewhere>
//   L1 spawn   a spawn/execFile child that is never waited for, killed, unref'd, returned or stored
//   L2 open    fs.openSync whose descriptor is never closed in the same function
//   L3 timer   setInterval whose handle is neither stored (so it can be cleared) nor unref'd
//   L4 grows   a module level Map, Set or array that is added to but never shrunk anywhere in the file
const text = (ctx, node) => ctx.sourceCode.getText(node);
const hasOk = (ctx, node) => ctx.sourceCode.lines[node.loc.start.line - 1].includes("leak-ok");
const calleeName = (n) => (n.callee.type === "Identifier" ? n.callee.name : n.callee.type === "MemberExpression" ? n.callee.property.name : "");

const spawnRule = {
  meta: { type: "problem", messages: { l1: "L1 spawn: the child process is never waited for, killed, unref'd, returned or stored" } },
  create(ctx) {
    return {
      CallExpression(node) {
        if (!["spawn", "execFile"].includes(calleeName(node)) || hasOk(ctx, node)) return;
        // Climb through a chain such as spawn(...).on(...).unref()
        let top = node;
        while (top.parent && top.parent.type === "MemberExpression" && top.parent.object === top && top.parent.parent && top.parent.parent.type === "CallExpression") top = top.parent.parent;
        const chain = text(ctx, top);
        if (/\.(unref|kill)\(/.test(chain)) return;
        const p = top.parent;
        if (p && ["VariableDeclarator", "AssignmentExpression", "ReturnStatement", "ArrowFunctionExpression"].includes(p.type)) return; // kept or handed on
        if (p && p.type === "CallExpression" && p.arguments.includes(top)) return; // passed on
        const fn = ctx.sourceCode.getAncestors(node).reverse().find((a) => /Function/.test(a.type));
        const scope = fn ? text(ctx, fn) : "";
        if (/(?:\bawait\b|\.on\(["'](?:exit|close)["'])/.test(chain) || (node.callee.name === "execFile" && node.arguments.some((a) => /Function/.test(a.type)))) return; // has a callback: it ends by itself
        ctx.report({ node, messageId: "l1" });
      },
    };
  },
};

const openRule = {
  meta: { type: "problem", messages: { l2: "L2 open: fs.openSync descriptor is never closed in this function" } },
  create(ctx) {
    return {
      CallExpression(node) {
        if (calleeName(node) !== "openSync" || hasOk(ctx, node)) return;
        const fn = ctx.sourceCode.getAncestors(node).reverse().find((a) => /Function/.test(a.type));
        const scope = fn ? text(ctx, fn) : text(ctx, ctx.sourceCode.ast);
        // handed to a child process (stdio) or closed here
        if (/closeSync\(/.test(scope) || /stdio\s*:/.test(scope)) return;
        ctx.report({ node, messageId: "l2" });
      },
    };
  },
};

const timerRule = {
  meta: { type: "problem", messages: { l3: "L3 timer: setInterval handle is not stored (cannot be cleared) and not unref'd" } },
  create(ctx) {
    return {
      CallExpression(node) {
        if (calleeName(node) !== "setInterval" || hasOk(ctx, node)) return;
        const p = node.parent;
        if (p && ["VariableDeclarator", "AssignmentExpression", "ReturnStatement"].includes(p.type)) return;
        if (p && p.type === "MemberExpression" && p.property.name === "unref") return;
        ctx.report({ node, messageId: "l3" });
      },
    };
  },
};

const growsRule = {
  meta: { type: "problem", messages: { l4: "L4 grows: '{{name}}' is added to but never shrunk (no delete, clear, shift, pop, splice or reassignment) anywhere in this file" } },
  create(ctx) {
    const src = ctx.sourceCode.getText();
    return {
      VariableDeclarator(node) {
        if (node.id.type !== "Identifier" || !node.init || hasOk(ctx, node)) return;
        const scopeOk = ctx.sourceCode.getAncestors(node).every((a) => !/Function/.test(a.type)); // module level only
        if (!scopeOk) return;
        const init = text(ctx, node.init);
        const kind = /^new (Map|Set)\b/.test(init) ? "mapset" : /^\[\s*\]$/.test(init) ? "array" : null;
        if (!kind) return;
        const n = node.id.name.replace(/[$]/g, "\\$&");
        const grows = new RegExp(`\\b${n}\\.(set|add|push|unshift)\\(`).test(src);
        // The declaration itself is one assignment. A second one means the collection is replaced, which empties it.
        const assigns = (src.match(new RegExp(`\\b${n}\\s*=(?!=)`, "g")) || []).length;
        const shrinks = assigns > 1 || new RegExp(`\\b${n}\\.(delete|clear|shift|pop|splice)\\(|\\b${n}\\.length\\s*=`).test(src);
        if (grows && !shrinks) ctx.report({ node, messageId: "l4", data: { name: node.id.name } });
      },
    };
  },
};

export default { rules: { "leak-spawn": spawnRule, "leak-open": openRule, "leak-timer": timerRule, "leak-grows": growsRule } };
