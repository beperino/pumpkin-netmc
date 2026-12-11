// Copyright 2016 Amanieu d'Antras
//
// Licensed under the Apache License, Version 2.0, <LICENSE-APACHE or
// http://apache.org/licenses/LICENSE-2.0> or the MIT license <LICENSE-MIT or
// http://opensource.org/licenses/MIT>, at your option. This file may not be
// copied, modified, or distributed except according to those terms.

//! NetMC patch: upstream panics here unless built with the nightly-only `nightly` feature.
//! wasm32-wasip1-threads has real threads, so park them with std's `thread::park`, which is
//! stable and built on the same wasm atomics.

use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::{self, Thread};
use std::time::Instant;

pub struct ThreadParker {
    parked: AtomicBool,
    thread: OnceLock<Thread>,
}

impl super::ThreadParkerT for ThreadParker {
    type UnparkHandle = UnparkHandle;

    const IS_CHEAP_TO_CONSTRUCT: bool = true;

    fn new() -> ThreadParker {
        ThreadParker { parked: AtomicBool::new(false), thread: OnceLock::new() }
    }

    unsafe fn prepare_park(&self) {
        self.thread.get_or_init(thread::current);
        self.parked.store(true, Ordering::Relaxed);
    }

    unsafe fn timed_out(&self) -> bool {
        self.parked.load(Ordering::Relaxed)
    }

    unsafe fn park(&self) {
        while self.parked.load(Ordering::Acquire) {
            thread::park();
        }
    }

    unsafe fn park_until(&self, timeout: Instant) -> bool {
        while self.parked.load(Ordering::Acquire) {
            let now = Instant::now();
            if now >= timeout {
                return false;
            }
            thread::park_timeout(timeout - now);
        }
        true
    }

    unsafe fn unpark_lock(&self) -> UnparkHandle {
        // Cloned now: once `parked` is cleared the parked thread may exit and free `self`.
        UnparkHandle { parker: self, thread: self.thread.get().cloned() }
    }
}

pub struct UnparkHandle {
    parker: *const ThreadParker,
    thread: Option<Thread>,
}

impl super::UnparkHandleT for UnparkHandle {
    unsafe fn unpark(self) {
        (*self.parker).parked.store(false, Ordering::Release);
        if let Some(thread) = self.thread {
            thread.unpark();
        }
    }
}

pub fn thread_yield() {
    thread::yield_now();
}
