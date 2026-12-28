// The browser half for the web profile of DeepSeek Harness: the lines above the message box and the settings form.
// dsh serves this file as it is, so it has no imports. The page provides React and the form controls.
// The ID must be the name of the package that dsh installs.
window.__ModuleLoader__.load({
  id: 'dsh-modulator',
  factory(require) {
    const { jsx, jsxs } = require('react/jsx-runtime');
    const { SettingsForm, SettingsFormModel, SettingsValueField, settingsTextField } =
      require('@deepseek-ai/dsh-client-ui-primitives/client');

    const PACKAGE = 'dsh-modulator';
    const ROW = 'modulator'; // The ID of the plugin in cordis.patch.yml.
    const NS = 'modulator';
    const EVENTS = 'modulator/events'; // `NOTICE_PATH` in notices.mjs, below the base URL of the page.
    const FIELDS = [
      { name: 'mode', choices: ['active', 'silent', 'off'] },
      { name: 'role', choices: ['chat', 'build', 'review'] },
      { name: 'review_model' },
      { name: 'second_look' },
      { name: 'disabled_rules' },
    ];

    const en = {
      summary: 'Checks that a build is finished before the agent stops.',
      scope: 'A change applies to new sessions. An empty field uses your user config or the default.',
      mode: 'Modulator', mode_hint: '', mode_none: 'Default (on)',
      mode_active: 'On', mode_silent: 'Record only', mode_off: 'Off',
      role: 'Checks of a new session', role_hint: '/modulator-build turns on the build checks for one session.', role_none: 'Default (reminders only)',
      role_chat: 'Reminders only', role_build: 'Build checks', role_review: 'Review checks',
      review_model: 'Review model', review_model_hint: 'provider/model. Empty: the model of the build. Your provider bills a review.',
      second_look: 'Second look model', second_look_hint: 'provider/model. Empty: no second look.',
      disabled_rules: 'Rules to turn off', disabled_rules_hint: 'IDs separated by commas. fresh-self-review turns off the review of a build.',
      overridden: 'Changed', reset: 'Reset', readOnly: 'These settings are read-only.',
      unavailable: 'Modulator is not running, so its settings are not available.',
      save: 'Save changes', saving: 'Saving…', saveFailed: 'dsh did not accept these values. Correct them and save again.', invalid: 'Not a valid value.',
    };
    const zh = {
      summary: '在 Agent 结束之前检查构建是否完成。',
      scope: '更改对新会话生效。留空则使用环境变量或默认值。',
      mode: 'Modulator', mode_hint: '', mode_none: '默认（开启）',
      mode_active: '开启', mode_silent: '仅记录', mode_off: '关闭',
      role: '新会话的检查', role_hint: '/modulator-build 只为一个会话开启构建检查。', role_none: '默认（仅提醒）',
      role_chat: '仅提醒', role_build: '构建检查', role_review: '评审检查',
      review_model: '评审模型', review_model_hint: 'provider/model。留空：使用构建的模型。评审由你的模型服务商计费。',
      second_look: '复查模型', second_look_hint: 'provider/model。留空：不复查。',
      disabled_rules: '关闭的规则', disabled_rules_hint: '用逗号分隔的规则 ID。fresh-self-review 会关闭构建评审。',
      overridden: '已更改', reset: '重置', readOnly: '这些设置为只读。',
      unavailable: 'Modulator 未运行，因此无法设置。',
      save: '保存更改', saving: '保存中…', saveFailed: 'dsh 没有接受这些值。请修改后重新保存。', invalid: '无效的值。',
    };

    const color = (token) => `var(--dsw-alias-${token})`;

    /** The last lines of one session, newest last. The page never sends them to the agent. */
    function Lines({ useLines }) {
      const lines = useLines((value) => value);
      if (!lines.length) return null;
      return jsx('div', {
        role: 'status', 'data-modulator-lines': '',
        style: { // As wide as the message box.
          boxSizing: 'border-box', width: '100%', maxWidth: 'var(--dsh-composer-card-max-width)', margin: '0 auto',
          padding: '4px 12px', fontSize: 12, lineHeight: '18px', color: color('label-secondary'),
        },
        children: lines.map((line, index) => jsx('div', { style: { overflowWrap: 'anywhere' }, children: line }, index)),
      });
    }

    function createLines(ctx) {
      const stores = new Map();
      const storeOf = (session) => {
        let store = stores.get(session);
        if (!store) {
          const listeners = new Set();
          let lines = [];
          store = {
            getSnapshot: () => lines,
            subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
            set(next) { lines = next; for (const listener of [...listeners]) listener(); },
          };
          stores.set(session, store);
        }
        return store;
      };
      ctx.effect(() => {
        const source = new EventSource(new URL(EVENTS, document.baseURI)); // It connects again by itself.
        source.onmessage = ({ data }) => {
          const { session, lines } = JSON.parse(data);
          storeOf(session).set(lines);
        };
        return () => source.close();
      }, 'modulator: lines');
      return storeOf;
    }

    function Choice({ id, label, hint, none, options, text, disabled, onEdit }) {
      return jsxs('div', {
        style: { display: 'flex', flexDirection: 'column', gap: 6, padding: '12px 0', borderBottom: `0.5px solid ${color('border-l2')}` },
        children: [
          jsx('label', { htmlFor: id, style: { fontSize: 13, fontWeight: 500, color: color('label-primary') }, children: label }),
          jsxs('select', {
            id, value: text, disabled, onChange: (event) => onEdit(event.target.value),
            'aria-describedby': hint ? `${id}-hint` : undefined,
            style: {
              height: 36, padding: '0 8px', borderRadius: 8, font: 'inherit', fontSize: 13,
              color: color('label-primary'), background: 'transparent', border: `1px solid ${color('border-l2')}`,
            },
            children: [
              jsx('option', { value: '', children: none }, ''),
              // A value from a file that is not one of the choices stays visible.
              ...(text && !options.some(([value]) => value === text) ? [[text, text]] : []).concat(options)
                .map(([value, name]) => jsx('option', { value, children: name }, value)),
            ],
          }),
          hint && jsx('p', { id: `${id}-hint`, style: { margin: 0, fontSize: 12, color: color('label-tertiary') }, children: hint }),
        ],
      });
    }

    function Settings({ t, useForm, edit, resetField, save, discard, view }) {
      const state = useForm((value) => value);
      if (view === 'summary') return t('summary');
      const labels = Object.fromEntries(['unavailable', 'readOnly', 'saveFailed', 'save', 'saving'].map((key) => [key, t(key)]));
      return jsxs(SettingsForm, {
        labels, state, onSave: save, onDiscard: discard,
        children: [
          jsx('p', { style: { margin: 0, fontSize: 12, color: color('label-tertiary') }, children: t('scope') }, 'scope'),
          ...FIELDS.map(({ name, choices }) => {
            const props = {
              id: `modulator-${name}`, label: t(name), hint: t(`${name}_hint`), disabled: !state.writable,
              onEdit: (text) => edit(name, text), ...state[name],
            };
            return choices
              ? jsx(Choice, { ...props, none: t(`${name}_none`), options: choices.map((value) => [value, t(`${name}_${value}`)]) }, name)
              : jsx(SettingsValueField, {
                ...props, overriddenLabel: t('overridden'), resetLabel: t('reset'), invalidLabel: t('invalid'), onReset: () => resetField(name),
              }, name);
          }),
        ],
      });
    }

    // A list in a file is one line of text in the form.
    const field = (name) => {
      const spec = settingsTextField(name);
      return { ...spec, format: (value) => spec.format(Array.isArray(value) ? value.join(', ') : value) };
    };

    return {
      inject: ['slots', 'locale', 'configForms'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'modulator: dictionaries');
        const storeOf = createLines(ctx);
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock', id: NS, order: 30, inject: (session) => ({ hooks: { lines: storeOf(session) } }),
        }, Lines));

        const form = new SettingsFormModel(ctx.configForms.get(ROW), FIELDS.map(({ name }) => field(name)));
        const store = form.bind(() => ({
          ...form.shell(), ...Object.fromEntries(FIELDS.map(({ name }) => [name, form.field(name)])),
        }));
        ctx.effect(() => () => form.dispose(), 'modulator: form');
        ctx.effect(() => ctx.configForms.whileServed([ROW], () => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config', key: PACKAGE, locale: NS, inject: () => ({ hooks: { form: store }, ...form.actions() }),
        }, Settings))), 'modulator: settings');
      },
    };
  },
});
