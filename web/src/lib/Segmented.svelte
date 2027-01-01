<!-- A row of buttons to pick one of. They're radio buttons, so the arrow keys work. -->
<script lang="ts" generics="T extends string">
  interface Props {
    label: string;
    options: { value: T; label: string }[];
    value: T | null;
    onchange: (value: T) => void;
  }
  let { label, options, value, onchange }: Props = $props();
  const name = $props.id();
</script>

<fieldset>
  <legend>{label}</legend>
  <div class="options">
    {#each options as option (option.value)}
      <label>
        <input
          type="radio"
          {name}
          value={option.value}
          checked={option.value === value}
          onchange={() => onchange(option.value)}
        />
        {option.label}
      </label>
    {/each}
  </div>
</fieldset>

<style>
  fieldset {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    margin: 0;
    padding: 0;
    border: 0;
  }

  legend {
    float: left; /* so that it's laid out like the rest */
    padding: 0;
    color: var(--text-secondary);
    font-size: var(--font-size-small);
  }

  .options {
    display: flex;
    overflow: hidden;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
  }

  label {
    position: relative;
    padding: var(--space-1) var(--space-2);
    white-space: nowrap;
    cursor: pointer;
  }

  label + label {
    border-left: 1px solid var(--border);
  }

  label:hover,
  label:has(:checked) {
    background: var(--hover);
  }

  label:has(:checked) {
    font-weight: var(--weight-strong);
  }

  label:has(:focus-visible) {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }

  input {
    position: absolute;
    opacity: 0;
  }
</style>
