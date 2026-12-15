import argparse
import asyncio


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=("task", "service"))
    if parser.parse_args().mode == "task":
        from .task import main as task
        return asyncio.run(task())
    import uvicorn
    from .service import app
    uvicorn.run(app(), host="0.0.0.0", port=8000, access_log=False)


if __name__ == "__main__":
    raise SystemExit(main())
