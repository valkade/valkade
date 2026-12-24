import { TestBed, type ComponentFixture } from '@angular/core/testing';
import type { AssistantMemoryItem } from '@shared/types/assistant';
import { beforeEach, describe, expect, it } from 'vitest';
import { ElectronService } from '../../../core/electron.service';
import { lucideAppProviders } from '../../../lucide-setup';
import { fakeElectron } from '../assistant-testing';
import { AssistantMemoryComponent } from './assistant-memory';

function item(id: string, text: string, project: AssistantMemoryItem['project'] = null): AssistantMemoryItem {
  return { id, text, project, at: '2026-12-22T09:14:00.000Z', turnId: 't1' };
}

describe('AssistantMemoryComponent', () => {
  let electron: ReturnType<typeof fakeElectron>;
  let fixture: ComponentFixture<AssistantMemoryComponent>;
  let host: HTMLElement;

  beforeEach(() => {
    electron = fakeElectron();
    TestBed.configureTestingModule({
      imports: [AssistantMemoryComponent],
      providers: [...lucideAppProviders, { provide: ElectronService, useValue: electron }],
    });
  });

  async function refresh(): Promise<void> {
    fixture.detectChanges();
    await new Promise((resolve) => setTimeout(resolve));
    await fixture.whenStable();
    fixture.detectChanges();
  }

  async function open(items: AssistantMemoryItem[], on = true): Promise<void> {
    electron.memories = { ok: true, on, items };
    fixture = TestBed.createComponent(AssistantMemoryComponent);
    host = fixture.nativeElement as HTMLElement;
    document.body.append(host);
    await refresh();
  }

  async function click(name: string): Promise<void> {
    const found = Array.from(host.querySelectorAll('button')).find(
      (b) => b.getAttribute('aria-label') === name || b.textContent?.trim() === name,
    );
    if (!found) throw new Error(`No button "${name}" in: ${host.textContent}`);
    found.click();
    await refresh();
  }

  const key = async (name: string): Promise<KeyboardEvent> => {
    const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true });
    host.querySelector('textarea')!.dispatchEvent(event);
    await refresh();
    return event;
  };

  it('lists what is about the user first, then each project', async () => {
    const notes = { id: 'n', name: 'notes' };
    await open([
      item('1', 'Uses SQLite.', { id: 'w', name: 'weather' }),
      item('2', 'Likes tea.'),
      item('3', 'Ships on fridays.', notes),
      item('4', 'Likes short answers.'),
    ]);
    const groups = Array.from(host.querySelectorAll('section')).map((s) => [
      s.querySelector('h2')?.textContent,
      ...Array.from(s.querySelectorAll('.memory__text')).map((t) => t.textContent),
    ]);
    expect(groups).toEqual([
      ['About you', 'Likes short answers.', 'Likes tea.'],
      ['notes', 'Ships on fridays.'],
      ['weather', 'Uses SQLite.'],
    ]);
  });

  it('changes the words of one, and Escape leaves only its field', async () => {
    await open([item('1', 'Likes tea.')]);
    await click('Change: Likes tea.');
    expect((await key('Escape')).defaultPrevented).toBe(true);
    expect(host.querySelector('textarea')).toBeNull();
    await click('Change: Likes tea.');
    host.querySelector('textarea')!.value = ' Likes green\n tea. ';
    electron.memories = { ok: true, on: true, items: [item('1', 'Likes green tea.')] };
    await key('Enter');
    expect(electron.named('memoryEdit')).toEqual([['1', 'Likes green tea.']]);
    expect(host.querySelector('.memory__text')?.textContent).toBe('Likes green tea.');
  });

  it('keeps the field open and says why when the change is refused', async () => {
    await open([item('1', 'Likes tea.')]);
    await click('Change: Likes tea.');
    host.querySelector('textarea')!.value = 'The password is x';
    electron.result = { ok: false, error: 'Passwords are not kept in memory.' };
    await click('Save');
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Passwords are not kept in memory.');
    expect(host.querySelector('textarea')).toBeTruthy();
  });

  it('deletes only after asking', async () => {
    await open([item('1', 'Likes tea.')]);
    await click('Forget: Likes tea.');
    await click('Keep it');
    expect(electron.named('memoryRemove')).toEqual([]);
    await click('Forget: Likes tea.');
    electron.memories = { ok: true, on: true, items: [] };
    await click('Forget it');
    expect(electron.named('memoryRemove')).toEqual([['1']]);
    expect(host.textContent).toContain('Nothing yet.');
  });

  it('turns memory off and on, and reads again when the assistant saved something', async () => {
    await open([]);
    electron.memories = { ok: true, on: false, items: [] };
    await click('Turn memory off');
    expect(host.textContent).toContain('Memory is off.');
    electron.memories = { ok: true, on: true, items: [item('1', 'Likes tea.')] };
    await click('Turn memory on');
    expect(electron.named('memoryOn')).toEqual([[false], [true]]);
    const read = electron.named('memories').length;
    fixture.componentRef.setInput('version', 'memory:1:x');
    await refresh();
    expect(electron.named('memories')).toHaveLength(read + 1);
  });

  it('says so when the memory does not open', async () => {
    electron.memories = { ok: false, error: 'The memory didn’t open.' };
    fixture = TestBed.createComponent(AssistantMemoryComponent);
    host = fixture.nativeElement as HTMLElement;
    await refresh();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('The memory didn’t open.');
    expect(host.textContent).not.toContain('Nothing yet');
  });
});
