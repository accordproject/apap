
/**
 * `concerto compile` downloads a model's imports in parallel and emits their
 * schemas in the order the downloads finish, so `components.schemas` comes out
 * in a different order from run to run. These helpers put the schemas in a
 * fixed order instead: the model's own namespace first, then each imported
 * namespace in the order the model imports it, then any other namespace
 * alphabetically. Schemas keep their generated order within a namespace.
 */

const NAMESPACE_RX = /^\s*namespace\s+(\S+)/m;
// `import a.b@1.0.0.Name from ...`, `import a.b@1.0.0.{A,B} from ...`, `import a.b@1.0.0.* from ...`
const IMPORT_RX = /^\s*import\s+(.+?)\.(?:\{[^}]*\}|\*|[A-Za-z_$][\w$]*)\s+from\b/gm;

function namespaceOrder(modelText) {
    const own = modelText.match(NAMESPACE_RX);
    const order = own ? [own[1]] : [];
    for (const [, namespace] of modelText.matchAll(IMPORT_RX)) {
        if (!order.includes(namespace)) {
            order.push(namespace);
        }
    }
    return order;
}

function namespaceOf(schemaName) {
    return schemaName.slice(0, schemaName.lastIndexOf('.'));
}

function orderSchemas(openapi, modelText) {
    const schemas = openapi.components?.schemas;
    if (!schemas) {
        return;
    }
    const known = namespaceOrder(modelText);
    const rank = (namespace) => {
        const index = known.indexOf(namespace);
        return index === -1 ? known.length : index;
    };
    const names = Object.keys(schemas);
    const position = new Map(names.map((name, index) => [name, index]));
    names.sort((a, b) => {
        const nsA = namespaceOf(a);
        const nsB = namespaceOf(b);
        return rank(nsA) - rank(nsB)
            || (nsA < nsB ? -1 : nsA > nsB ? 1 : 0)
            || position.get(a) - position.get(b);
    });
    openapi.components.schemas = Object.fromEntries(names.map((name) => [name, schemas[name]]));
}

module.exports = { namespaceOrder, orderSchemas };
