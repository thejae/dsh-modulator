// Settings of the DeepSeek Harness plugin. `Config` describes them to the host, which then checks, saves and
// serves them, and `client.js` draws the form.
// The host provides the schema library. Without it, as in tests, there is no schema and every option still works.
// Pure Node >=22.19 ESM, zero external dependencies.

const z = await import('@deepseek-ai/schemastery').then((library) => library.default, () => null);

// A field has no default here: a default would hide the same setting in the user config.
// Each field also accepts any text, because Modulator reports a wrong value itself and the session continues.
const choice = (options, about) => z.union([
  ...Object.entries(options).map(([value, label]) => z.const(value).description(label)),
  z.string().hidden(),
]).description(about).volatile();
const text = (about) => z.string().description(about).volatile();
const list = (about) => z.union([z.string(), z.array(z.string())]).description(about).volatile();

export const Config = z ? z.object({
  mode: choice({
    active: 'On', silent: 'Record only', off: 'Off',
  }, 'What Modulator does. Default: on.'),
  role: choice({
    chat: 'Reminders only, until a build command', build: 'Build checks in every session', review: 'Review checks in every session',
  }, 'Which checks a new session starts with. Default: reminders only.'),
  stacks: list('Stack packs, separated by commas, or none. Default: detected in the project.'),
  disabled_rules: list('Rules to turn off, separated by commas. fresh-self-review turns off the review of a build.'),
  review_model: text('Model that reviews a build, as provider/model. Default: the model of the build.'),
  second_look: text('Model that takes a second look at a build, as provider/model. Default: none.'),
  witness: text('Models that test a finished build, as provider/model. Default: none.'),
}) : undefined;

/** The settings as plain values. The host passes a field that the form can change as a reference. */
export function readSettings(config = {}) {
  return Object.fromEntries(Object.entries(config ?? {})
    .map(([key, value]) => [key, typeof value?.get === 'function' && !(value instanceof Map) ? value.get() : value])
    .filter(([, value]) => value !== undefined));
}
