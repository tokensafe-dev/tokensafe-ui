import fs from 'node:fs';
import path from 'node:path';
import * as parser from '@babel/parser';
import type {
  StaticDiscoveredComponent,
  StaticDiscoveredRoute,
  StaticDiscoveryResult,
} from '@tokensafe-ui/oumv/static';

/**
 * Static Angular index.
 *
 * Angular has no JSX and no `__file` marker, so the shared TSX scanner in
 * `@tokensafe-ui/oumv/static` cannot see a component: a component is a class
 * with a `@Component({ selector })` decorator. This scanner reads those classes
 * (name, selector, class body range, `@Input()`/`input()` props) and the route
 * tables, and returns the same `StaticDiscoveryResult` shape so the shared RPC
 * controller can use it unchanged. It never executes project code.
 */

const SOURCE_FILE = /\.(ts|mts|js|mjs)$/;
const SKIPPED_DIRS = new Set([
  'node_modules',
  'dist',
  'public',
  'backups',
  'graphify-out',
  '.angular',
  '.git',
  '.claude',
  '.worktrees',
  '.bun-cache',
  'out-tsc',
  'coverage',
]);

function isMinifiedBundle(filePath: string, source?: string): boolean {
  if (/\.min\.(m|c)?js$/i.test(filePath)) return true;
  if (source !== undefined && source.length > 4096) {
    const lines = source.split('\n').length || 1;
    if (source.length / lines > 400) return true;
  }
  return false;
}

function walkSourceFiles(rootDir: string): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || SKIPPED_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && SOURCE_FILE.test(entry.name) && !isMinifiedBundle(entry.name)) files.push(full);
    }
  };
  walk(rootDir);
  return files;
}

function decoratorName(decorator: any): string | undefined {
  const expression = decorator?.expression;
  if (!expression) return undefined;
  if (expression.type === 'CallExpression') {
    const callee = expression.callee;
    if (callee?.type === 'Identifier') return callee.name;
    if (callee?.type === 'MemberExpression' && callee.property?.type === 'Identifier') {
      return callee.property.name;
    }
  }
  if (expression.type === 'Identifier') return expression.name;
  return undefined;
}

/** The `@Component({...})` object literal of a class declaration, if any. */
function componentOptions(declaration: any): any | null {
  for (const decorator of declaration.decorators || []) {
    if (decoratorName(decorator) !== 'Component') continue;
    const argument = decorator.expression?.arguments?.[0];
    if (argument && argument.type === 'ObjectExpression') return argument;
  }
  return null;
}

function propertyValue(objectNode: any, name: string): any {
  for (const property of objectNode.properties || []) {
    if (property.type !== 'ObjectProperty' && property.type !== 'Property') continue;
    const key = property.key;
    const keyName = key?.type === 'Identifier' ? key.name : key?.type === 'StringLiteral' ? key.value : undefined;
    if (keyName === name) return property.value;
  }
  return undefined;
}

function stringValue(node: any): string | undefined {
  if (!node) return undefined;
  if (node.type === 'StringLiteral') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis[0]?.value?.cooked;
  }
  return undefined;
}

/** DOM event names bound in an Angular template: `(click)="..."`, `(submit)` … */
function templateEvents(template: string): string[] {
  const events = new Set<string>();
  for (const match of template.matchAll(/\(([a-zA-Z][\w:.-]*)\)\s*=/g)) events.add(match[1]);
  return Array.from(events).slice(0, 20);
}

/** `@Input() name` and `name = input()` / `input.required()` on the class body. */
function declaredInputs(declaration: any): string[] {
  const inputs: string[] = [];
  for (const member of declaration.body?.body || []) {
    if (member.type !== 'ClassProperty' && member.type !== 'PropertyDefinition') continue;
    const key = member.key;
    const name = key?.type === 'Identifier' ? key.name : key?.type === 'StringLiteral' ? key.value : undefined;
    if (!name) continue;
    const hasDecorator = (member.decorators || []).some((decorator: any) => decoratorName(decorator) === 'Input');
    const initializer = member.value;
    const isSignalInput =
      initializer?.type === 'CallExpression' &&
      ((initializer.callee?.type === 'Identifier' && initializer.callee.name === 'input') ||
        (initializer.callee?.type === 'MemberExpression' &&
          initializer.callee.object?.name === 'input' &&
          initializer.callee.property?.name === 'required'));
    if (hasDecorator || isSignalInput) inputs.push(name);
  }
  return inputs;
}

function readTemplateText(componentFile: string, options: any): string {
  const inline = stringValue(propertyValue(options, 'template'));
  if (inline) return inline;
  const templateUrl = stringValue(propertyValue(options, 'templateUrl'));
  if (!templateUrl) return '';
  try {
    return fs.readFileSync(path.resolve(path.dirname(componentFile), templateUrl), 'utf-8');
  } catch {
    return '';
  }
}

function unwrapClass(node: any): any | null {
  if (!node) return null;
  if (node.type === 'ClassDeclaration') return node;
  if (
    (node.type === 'ExportNamedDeclaration' || node.type === 'ExportDefaultDeclaration') &&
    node.declaration?.type === 'ClassDeclaration'
  ) {
    return node.declaration;
  }
  return null;
}

export function scanAngularProject(rootDir: string): StaticDiscoveryResult {
  const components: StaticDiscoveredComponent[] = [];
  const routes: StaticDiscoveredRoute[] = [];
  const files = walkSourceFiles(rootDir);

  for (const file of files) {
    let source = '';
    try {
      source = fs.readFileSync(file, 'utf-8');
    } catch {
      continue;
    }
    if (isMinifiedBundle(file, source)) continue;
    const relPath = path.relative(rootDir, file).split(path.sep).join('/');

    if (source.includes('@Component')) {
      let ast: any = null;
      try {
        ast = parser.parse(source, {
          sourceType: 'module',
          plugins: ['typescript', 'decorators-legacy'],
        });
      } catch {
        ast = null;
      }
      for (const topLevel of ast?.program?.body || []) {
        const declaration = unwrapClass(topLevel);
        if (!declaration || !declaration.id) continue;
        const options = componentOptions(declaration);
        if (!options) continue;
        const selector = stringValue(propertyValue(options, 'selector'));
        if (!selector) continue;
        const template = readTemplateText(file, options);
        const inputs = declaredInputs(declaration);
        components.push({
          id: `frontend.component:${declaration.id.name}`,
          name: declaration.id.name,
          filePath: relPath,
          lineStart: declaration.loc?.start?.line ?? 1,
          lineEnd: declaration.loc?.end?.line ?? 1,
          ...(inputs.length > 0 ? { propsInterface: inputs.join(', ') } : {}),
          actionTriggers: templateEvents(template),
          isDefaultExport: topLevel.type === 'ExportDefaultDeclaration',
        });
      }
    }

    // Route tables: `{ path: 'x', component: Y }` and lazy `loadComponent`.
    const lines = source.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const pathMatch = /path\s*:\s*['"]([^'"]*)['"]/.exec(lines[i]);
      if (!pathMatch) continue;
      const windowText = lines.slice(Math.max(0, i - 4), Math.min(lines.length, i + 10)).join('\n');
      if (!/component\s*:|loadComponent\s*:/.test(windowText)) continue;
      const eagerMatch = /component\s*:\s*([A-Za-z_$][\w$]*)/.exec(windowText);
      const lazyMatch = /then\s*\(\s*(?:\(\s*)?[A-Za-z_$][\w$]*\s*\)?\s*=>\s*[A-Za-z_$][\w$]*\.([A-Za-z_$][\w$]*)/.exec(
        windowText
      );
      const pathValue = pathMatch[1] || '/';
      routes.push({
        id: `frontend.route:${pathValue}`,
        path: pathValue,
        ...(eagerMatch?.[1] || lazyMatch?.[1] ? { componentName: eagerMatch?.[1] || lazyMatch?.[1] } : {}),
        filePath: relPath,
      });
    }
  }

  return { components, routes: routes.slice(0, 100), totalScannedFiles: files.length };
}
