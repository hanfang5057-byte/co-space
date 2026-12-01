//! Migration test helper. Never use on user data.
use cospace_review_core::storage;
use std::{env, path::Path};
fn main() {
    let path = env::args().nth(1).expect("path required");
    match storage::initialize(Path::new(&path), Path::new(&path).parent()) {
        Ok(_) => println!("ok"),
        Err(error) => {
            eprintln!("{}: {}", error.code().unwrap_or("SQLITE"), error);
            std::process::exit(1);
        }
    }
}
