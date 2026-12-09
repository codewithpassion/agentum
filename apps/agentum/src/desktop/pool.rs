//! Displays one per run, allocated by the client. Each allocation gets a generation from a
//! counter. A release ends the run's generation and leaves a tombstone, so a frame that arrives
//! after the run ended can't start a new display. A display that goes unused is reaped without a
//! tombstone, so a run that comes back later gets a fresh one.
use crate::computer::{Fault, OpResult};
use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

/// A run display that sees no op for this long is reaped. Long enough that a run thinking or
/// waiting for a person keeps its pages; short enough that a release lost offline is cleaned up.
pub const IDLE: Duration = Duration::from_secs(30 * 60);
/// How many released run ids are remembered.
const TOMBSTONES: usize = 512;

/// What the pool needs from a display: a way to end it.
pub trait RunDisplay: Send + Sync + 'static {
    /// Stops everything the display started and removes its files. Called once.
    fn release(&self);
}

enum Slot<D> {
    /// Counted against the cap while its launch runs, so two launches can't pass the cap.
    Starting { generation: u64 },
    Ready {
        display: Arc<D>,
        generation: u64,
        used: Instant,
    },
}

struct State<D> {
    slots: HashMap<String, Slot<D>>,
    released: VecDeque<String>,
    next_generation: u64,
}

pub struct Pool<D: RunDisplay> {
    cap: usize,
    state: Mutex<State<D>>,
    /// One launch at a time. A launch claims a display number and the base profile's lock under
    /// it, and a lookup of a display that is starting waits on it. Taken before `state`.
    launching: Mutex<()>,
}

fn closed() -> Fault {
    Fault::new(
        "desktop_unavailable",
        "this task's desktop was closed when the task ended",
    )
}

fn full(cap: usize) -> Fault {
    Fault::new(
        "desktop_full",
        format!(
            "All {cap} desktops on this computer are in use by other tasks. Try again in a minute."
        ),
    )
}

impl<D: RunDisplay> Pool<D> {
    pub fn new(cap: usize) -> Self {
        Self {
            cap,
            state: Mutex::new(State {
                slots: HashMap::new(),
                released: VecDeque::new(),
                next_generation: 1,
            }),
            launching: Mutex::new(()),
        }
    }

    /// The run's display. With `create`, one is launched when the run has none and the cap
    /// allows; without it, a run with no display gets `None`. A released run gets an error.
    pub fn get(
        &self,
        run_id: &str,
        create: bool,
        now: Instant,
        launch: impl FnOnce() -> OpResult<D>,
    ) -> OpResult<Option<Arc<D>>> {
        self.reap(now);
        let mut launch = Some(launch);
        loop {
            {
                let mut state = self.state.lock().unwrap();
                match state.slots.get_mut(run_id) {
                    Some(Slot::Ready { display, used, .. }) => {
                        *used = now;
                        return Ok(Some(display.clone()));
                    }
                    Some(Slot::Starting { .. }) => {}
                    None => {
                        if state.released.iter().any(|r| r == run_id) {
                            return Err(closed());
                        }
                        if !create {
                            return Ok(None);
                        }
                    }
                }
            }
            // Either the display is starting, or this call starts it: both take the launch turn.
            let turn = self.launching.lock().unwrap();
            let generation = {
                let mut state = self.state.lock().unwrap();
                if state.slots.contains_key(run_id) {
                    // It started, or failed, while this call waited for the turn. Look again.
                    drop(state);
                    drop(turn);
                    continue;
                }
                if state.released.iter().any(|r| r == run_id) {
                    return Err(closed());
                }
                // A lookup that waited on a launch that failed starts nothing itself.
                if !create {
                    return Ok(None);
                }
                if state.slots.len() >= self.cap {
                    return Err(full(self.cap));
                }
                let generation = state.next_generation;
                state.next_generation += 1;
                state
                    .slots
                    .insert(run_id.to_owned(), Slot::Starting { generation });
                generation
            };
            let Some(launch) = launch.take() else {
                return Err(Fault::new("op_failed", "desktop launch was already used"));
            };
            let launched = launch();
            drop(turn);
            let mut state = self.state.lock().unwrap();
            let current = matches!(
                state.slots.get(run_id),
                Some(Slot::Starting { generation: g }) if *g == generation
            );
            return match launched {
                Err(error) => {
                    if current {
                        state.slots.remove(run_id);
                    }
                    Err(error)
                }
                Ok(display) => {
                    let display = Arc::new(display);
                    if !current {
                        // The run ended while its display started: this generation is over.
                        drop(state);
                        display.release();
                        return Err(closed());
                    }
                    state.slots.insert(
                        run_id.to_owned(),
                        Slot::Ready {
                            display: display.clone(),
                            generation,
                            used: now,
                        },
                    );
                    Ok(Some(display))
                }
            };
        }
    }

    /// Ends the run's display and remembers the run, so nothing starts one for it again.
    /// Answers whether the run had a display.
    pub fn release(&self, run_id: &str) -> bool {
        let removed = {
            let mut state = self.state.lock().unwrap();
            if !state.released.iter().any(|r| r == run_id) {
                state.released.push_back(run_id.to_owned());
                if state.released.len() > TOMBSTONES {
                    state.released.pop_front();
                }
            }
            state.slots.remove(run_id)
        };
        match removed {
            Some(Slot::Ready {
                display,
                generation,
                ..
            }) => {
                tracing::info!(run_id, generation, "Ending a run's desktop");
                display.release();
                true
            }
            // The launch sees its slot gone and releases what it started.
            Some(Slot::Starting { .. }) => true,
            None => false,
        }
    }

    /// Every display that is up, for an op that reaches all of them.
    pub fn all(&self) -> Vec<Arc<D>> {
        self.state
            .lock()
            .unwrap()
            .slots
            .values()
            .filter_map(|slot| match slot {
                Slot::Ready { display, .. } => Some(display.clone()),
                Slot::Starting { .. } => None,
            })
            .collect()
    }

    /// Ends every display, for a client that stops.
    pub fn stop_all(&self) {
        let displays: Vec<Arc<D>> = {
            let mut state = self.state.lock().unwrap();
            state
                .slots
                .drain()
                .filter_map(|(_, slot)| match slot {
                    Slot::Ready { display, .. } => Some(display),
                    Slot::Starting { .. } => None,
                })
                .collect()
        };
        for display in displays {
            display.release();
        }
    }

    /// Ends displays nobody used for `IDLE`, away from the caller so its op isn't held up.
    fn reap(&self, now: Instant) {
        let idle: Vec<Arc<D>> = {
            let mut state = self.state.lock().unwrap();
            let stale: Vec<String> = state
                .slots
                .iter()
                .filter_map(|(run, slot)| match slot {
                    Slot::Ready { used, .. } if now.saturating_duration_since(*used) >= IDLE => {
                        Some(run.clone())
                    }
                    _ => None,
                })
                .collect();
            stale
                .into_iter()
                .filter_map(|run| match state.slots.remove(&run) {
                    Some(Slot::Ready {
                        display,
                        generation,
                        ..
                    }) => {
                        tracing::info!(run_id = run, generation, "Reaping an idle run desktop");
                        Some(display)
                    }
                    _ => None,
                })
                .collect()
        };
        if !idle.is_empty() {
            std::thread::spawn(move || {
                for display in idle {
                    display.release();
                }
            });
        }
    }

    #[cfg(test)]
    fn generation_of(&self, run_id: &str) -> Option<u64> {
        match self.state.lock().unwrap().slots.get(run_id)? {
            Slot::Ready { generation, .. } | Slot::Starting { generation } => Some(*generation),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[derive(Default)]
    struct Fake {
        released: Arc<AtomicUsize>,
    }
    impl RunDisplay for Fake {
        fn release(&self) {
            self.released.fetch_add(1, Ordering::SeqCst);
        }
    }
    fn fake(counter: &Arc<AtomicUsize>) -> impl FnOnce() -> OpResult<Fake> + use<> {
        let released = counter.clone();
        move || Ok(Fake { released })
    }
    fn wait_for(counter: &AtomicUsize, value: usize) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while counter.load(Ordering::SeqCst) != value {
            assert!(Instant::now() < deadline, "release never ran");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn each_run_gets_its_own_display_with_a_new_generation() {
        let pool = Pool::new(4);
        let released = Arc::new(AtomicUsize::new(0));
        let now = Instant::now();
        let one = pool.get("r1", true, now, fake(&released)).unwrap().unwrap();
        let two = pool.get("r2", true, now, fake(&released)).unwrap().unwrap();
        assert!(!Arc::ptr_eq(&one, &two));
        assert_eq!(pool.generation_of("r1"), Some(1));
        assert_eq!(pool.generation_of("r2"), Some(2));
        // The same run gets the same display, and no launch runs.
        let again = pool
            .get("r1", true, now, || -> OpResult<Fake> {
                panic!("a run with a display must not launch another")
            })
            .unwrap()
            .unwrap();
        assert!(Arc::ptr_eq(&one, &again));
        assert_eq!(pool.all().len(), 2);
    }

    #[test]
    fn without_create_a_run_with_no_display_gets_none() {
        let pool: Pool<Fake> = Pool::new(4);
        let got = pool
            .get("r1", false, Instant::now(), || -> OpResult<Fake> {
                panic!("a lookup must not launch")
            })
            .unwrap();
        assert!(got.is_none());
        assert!(pool.all().is_empty());
    }

    #[test]
    fn the_cap_refuses_a_new_run_with_desktop_full() {
        let pool = Pool::new(2);
        let released = Arc::new(AtomicUsize::new(0));
        let now = Instant::now();
        pool.get("r1", true, now, fake(&released)).unwrap();
        pool.get("r2", true, now, fake(&released)).unwrap();
        let error = pool
            .get("r3", true, now, fake(&released))
            .err()
            .expect("the third run is over the cap");
        assert_eq!(error.code, "desktop_full");
        assert!(error.message.contains("All 2 desktops"));
        // A release frees the slot for the next run.
        assert!(pool.release("r1"));
        assert!(
            pool.get("r3", true, now, fake(&released))
                .unwrap()
                .is_some()
        );
    }

    #[test]
    fn release_ends_the_display_and_a_late_frame_cannot_start_another() {
        let pool = Pool::new(4);
        let released = Arc::new(AtomicUsize::new(0));
        let now = Instant::now();
        pool.get("r1", true, now, fake(&released)).unwrap();
        assert!(pool.release("r1"));
        assert_eq!(released.load(Ordering::SeqCst), 1);
        let late = pool
            .get("r1", true, now, fake(&released))
            .err()
            .expect("a released run gets no new display");
        assert_eq!(late.code, "desktop_unavailable");
        assert!(!pool.release("r1"));
        assert!(!pool.release("never-started"));
        // A run released before it ever had a display is refused too.
        assert!(
            pool.get("never-started", true, now, fake(&released))
                .is_err()
        );
    }

    #[test]
    fn a_failed_launch_frees_its_slot() {
        let pool: Pool<Fake> = Pool::new(1);
        let now = Instant::now();
        let error = pool
            .get("r1", true, now, || {
                Err(Fault::new("desktop_unavailable", "no Xvfb"))
            })
            .err()
            .unwrap();
        assert_eq!(error.message, "no Xvfb");
        let released = Arc::new(AtomicUsize::new(0));
        assert!(
            pool.get("r2", true, now, fake(&released))
                .unwrap()
                .is_some()
        );
    }

    #[test]
    fn a_launch_that_finishes_after_its_release_is_ended() {
        let pool = Arc::new(Pool::new(4));
        let released = Arc::new(AtomicUsize::new(0));
        let (started, wait) = std::sync::mpsc::channel::<()>();
        let (go, gate) = std::sync::mpsc::channel::<()>();
        let launching = {
            let pool = pool.clone();
            let released = released.clone();
            std::thread::spawn(move || {
                pool.get("r1", true, Instant::now(), move || {
                    started.send(()).unwrap();
                    gate.recv().unwrap();
                    Ok(Fake { released })
                })
            })
        };
        wait.recv().unwrap();
        assert!(pool.release("r1"));
        go.send(()).unwrap();
        let result = launching.join().unwrap();
        assert_eq!(result.err().unwrap().code, "desktop_unavailable");
        assert_eq!(released.load(Ordering::SeqCst), 1);
        assert!(pool.all().is_empty());
    }

    #[test]
    fn a_lookup_while_the_display_starts_waits_for_it() {
        let pool = Arc::new(Pool::new(4));
        let released = Arc::new(AtomicUsize::new(0));
        let (started, wait) = std::sync::mpsc::channel::<()>();
        let (go, gate) = std::sync::mpsc::channel::<()>();
        let launching = {
            let pool = pool.clone();
            let released = released.clone();
            std::thread::spawn(move || {
                pool.get("r1", true, Instant::now(), move || {
                    started.send(()).unwrap();
                    gate.recv().unwrap();
                    Ok(Fake { released })
                })
            })
        };
        wait.recv().unwrap();
        let looking = {
            let pool = pool.clone();
            std::thread::spawn(move || {
                pool.get("r1", false, Instant::now(), || -> OpResult<Fake> {
                    panic!("a lookup must not launch")
                })
            })
        };
        std::thread::sleep(Duration::from_millis(20));
        go.send(()).unwrap();
        let first = launching.join().unwrap().unwrap().unwrap();
        let second = looking.join().unwrap().unwrap().unwrap();
        assert!(Arc::ptr_eq(&first, &second));
    }

    #[test]
    fn an_idle_display_is_reaped_without_a_tombstone() {
        let pool = Pool::new(4);
        let released = Arc::new(AtomicUsize::new(0));
        let start = Instant::now();
        pool.get("r1", true, start, fake(&released)).unwrap();
        pool.get("r2", true, start + IDLE / 2, fake(&released))
            .unwrap();
        // Any op reaps: r1 has been idle for IDLE, r2 for half of it.
        pool.get("r2", false, start + IDLE, fake(&released))
            .unwrap();
        wait_for(&released, 1);
        assert_eq!(pool.all().len(), 1);
        // The reaped run may come back and gets a fresh display, with a new generation.
        pool.get("r1", true, start + IDLE, fake(&released))
            .unwrap()
            .unwrap();
        assert_eq!(pool.generation_of("r1"), Some(3));
    }

    #[test]
    fn stop_all_ends_every_display() {
        let pool = Pool::new(4);
        let released = Arc::new(AtomicUsize::new(0));
        let now = Instant::now();
        pool.get("r1", true, now, fake(&released)).unwrap();
        pool.get("r2", true, now, fake(&released)).unwrap();
        pool.stop_all();
        assert_eq!(released.load(Ordering::SeqCst), 2);
        assert!(pool.all().is_empty());
    }
}
